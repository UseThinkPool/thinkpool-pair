// Personal-profile offer cards (docs/specs/2026-12-11-personal-profile.md).
//
// When an agent notices a durable fact about the owner on its own, it calls
// propose_profile instead of update_profile. The proposal is persisted here as
// PENDING and raised in the room as a "Remember this?" card only AFTER the
// proposing turn settles. Tapping Remember writes exactly the proposed line
// once through editAccountProfile; Not now discards the proposal; a drained,
// timed-out, withdrawn, or guest answer leaves it pending so a later pass can
// raise it again. An offer the owner keeps talking past is dropped after
// PROFILE_OFFER_MAX_TURNS of their turns.
//
// Records belong to one account (ownerUid) and one room. Listing, raising, and
// resolving only ever see records matching the bridge's current account, the
// pending cap is per room, and pending offers expire after 30 days.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { learnedDecisionFromCard } from './learned-skills.mjs'
import { PROFILE_EDIT_OPS, PROFILE_ITEM_MAX_CHARS, PROFILE_REASON_MAX_CHARS, PROFILE_SECTION_MAX_CHARS } from './personal-profile.mjs'

export const PROFILE_OFFER_LABELS = Object.freeze(['Remember', 'Not now'])
export const PROFILE_OFFER_QUESTION_ID = 'profile_offer'
export const PROFILE_OFFER_TOOL = 'mcp__thinkpool__propose_profile'
export const PROFILE_OFFER_LIMITS = Object.freeze({
  proposalsPerTurn: 2,
  directAddsPerTurn: 2,
  totalEditsPerTurn: 5,
})
// Per room (and per account): one dead room cannot exhaust another room's cap.
export const PROFILE_OFFER_PENDING_MAX = 20
// Unanswered offers expire so old rooms cannot accumulate pending rows forever.
export const PROFILE_OFFER_TTL_MS = 30 * 24 * 60 * 60 * 1000
// An offer still unanswered after this many person-sent turns in the terminal
// showing its card is dropped, the same as Not now. The count is stored with the
// record, so a bridge restart never gives an ignored card a fresh start.
export const PROFILE_OFFER_MAX_TURNS = 5
// A 'resolving' claim older than this is treated as orphaned even if its pid
// is still alive (hung write); a live, fresh claim is never released.
export const PROFILE_OFFER_CLAIM_LEASE_MS = 10 * 60 * 1000

export const profileOffersRoot = (root = process.env.TP_PAIR_ROOT || path.join(os.homedir(), '.thinkpool-pair')) =>
  path.join(path.resolve(root), '.profile-offers.json')

const oneLine = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
const sectionName = (value) => oneLine(value, PROFILE_SECTION_MAX_CHARS).replace(/^#+\s*/, '')
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const validOwner = (value) => typeof value === 'string' && value.trim().length > 0
const validRoom = (value) => typeof value === 'string' && value.trim().length > 0

const defaultIsAlive = (pid) => {
  const number = Number(pid)
  if (!Number.isInteger(number) || number <= 0) return false
  try { process.kill(number, 0); return true } catch (error) { return error?.code === 'EPERM' }
}

/** Normalize a proposal request. Returns { ok: false, message } on missing fields. */
export function normalizeProfileProposal(input = {}) {
  const section = sectionName(input.section)
  const text = oneLine(input.text, PROFILE_ITEM_MAX_CHARS)
  const reason = oneLine(input.reason, PROFILE_REASON_MAX_CHARS)
  if (!section) return { ok: false, message: 'section is required, for example Basics, Health, Goals, or Preferences' }
  if (!text) return { ok: false, message: 'text is required: the exact line the card will show' }
  if (!reason) return { ok: false, message: 'reason is required: why this will still be true in about six months' }
  return { ok: true, section, text, reason }
}

/** Per-turn direct-save gate: op=add is capped at 2, every op counts toward 5. */
export function profileEditGate({ op, adds = 0, edits = 0 } = {}) {
  if (Number(edits) >= PROFILE_OFFER_LIMITS.totalEditsPerTurn) {
    return { ok: false, code: 'edit_limit', message: `This turn already made ${PROFILE_OFFER_LIMITS.totalEditsPerTurn} profile edits; nothing more was saved. Ask the owner before saving more.` }
  }
  if (op === 'add' && Number(adds) >= PROFILE_OFFER_LIMITS.directAddsPerTurn) {
    return { ok: false, code: 'add_limit', message: `This turn already added ${PROFILE_OFFER_LIMITS.directAddsPerTurn} profile items directly; nothing more was saved. Use propose_profile for owner-confirmed additions, or ask the owner.` }
  }
  return { ok: true }
}

/** Per-turn proposal gate: at most 2 proposals per turn. */
export function profileProposalGate({ proposals = 0 } = {}) {
  if (Number(proposals) >= PROFILE_OFFER_LIMITS.proposalsPerTurn) {
    return { ok: false, code: 'proposal_limit', message: `This turn already proposed ${PROFILE_OFFER_LIMITS.proposalsPerTurn} profile items; nothing more was proposed.` }
  }
  return { ok: true }
}

/**
 * propose_profile is an Assistant-room tool. A known coding room does not
 * advertise it; an unknown room kind is not available either (the bridge learns
 * the kind from the first owner turn and caches it). update_profile is
 * unaffected.
 */
export const profileOffersAdvertisedForKind = (kind) => kind !== 'coding'

/** Why propose_profile is refused right now, or null when it may run. */
export function profileProposeRefusal({ kind, mode, flowRole, flowSessionId, flowTaskKey, sliceType, spawnedBy, scheduled } = {}) {
  if (kind !== 'assistant') return { code: kind === 'coding' ? 'coding_room' : 'room_kind_unknown', message: 'propose_profile is only available in Assistant rooms.' }
  if (mode === 'plan') return { code: 'plan_mode', message: 'Plan mode can read the profile but cannot propose changes. Nothing was proposed.' }
  if (flowRole || flowSessionId || flowTaskKey || sliceType === 'review' || spawnedBy || scheduled) {
    return { code: 'lane_ineligible', message: 'propose_profile is not available in this lane.' }
  }
  return null
}

/** True when a lane-pending entry is a profile offer card. */
export const isProfileOfferPending = (entry) => !!entry?.payload?.profileOffer

/**
 * Split a lane's pending cards for a drain. Profile offers survive soft drains
 * (turn settle, Stop, plan mode) and are only withdrawn when the lane closes.
 */
export function partitionPendingDrain(pending, { keepProfileOffers = false } = {}) {
  const entries = pending instanceof Map ? [...pending.entries()] : Array.isArray(pending) ? pending : Object.entries(pending || {})
  const kept = []
  const drained = []
  for (const [id, entry] of entries) {
    if (keepProfileOffers && isProfileOfferPending(entry)) kept.push([id, entry])
    else drained.push([id, entry])
  }
  return { kept, drained }
}

export function planPendingDrain(pending, options = {}) {
  const { kept, drained } = partitionPendingDrain(pending, options)
  return {
    keptIds: kept.map(([id]) => String(id)),
    drainedIds: drained.map(([id]) => String(id)),
    keptEntries: kept,
    drainedEntries: drained,
  }
}

/** Cards that actually block lane capacity; profile offers are optional. */
export function blockingPendingCount(pending) {
  if (!pending) return 0
  const entries = pending instanceof Map ? [...pending.values()] : Array.isArray(pending) ? pending : Object.values(pending)
  return entries.filter((entry) => entry && !isProfileOfferPending(entry)).length
}

/** Finished-worker continuations may run while only optional offers wait. */
export function workerCompletionAllowed({ busy = false, pending = null } = {}) {
  return !busy && blockingPendingCount(pending) === 0
}

/** Proposal ids that currently have a live card across the given sessions. */
export function pendingProfileOfferIds(sessions) {
  const ids = new Set()
  const list = sessions instanceof Map ? [...sessions.values()] : (sessions && typeof sessions === 'object' ? Object.values(sessions) : [])
  for (const session of list) {
    const pending = session?.pending
    if (!pending) continue
    for (const [, entry] of pending instanceof Map ? pending : Object.entries(pending)) {
      const id = entry?.payload?.profileOffer?.id
      if (id) ids.add(String(id))
    }
  }
  return ids
}

/**
 * The wire payload fields for the offer card. risk:'ask' keeps the durable
 * human-question resolution path (the responder, answers map, and both-client
 * cleanup already exist there); profileOffer carries the exact line to show.
 */
export function profileOfferCardFields(record) {
  const questions = [{
    id: PROFILE_OFFER_QUESTION_ID,
    header: 'Profile',
    multiSelect: false,
    question: 'Remember this line in the owner\'s profile?',
    options: PROFILE_OFFER_LABELS.map((label) => ({
      label,
      description: label === 'Remember' ? 'Save this line to the profile' : 'Do not save it',
    })),
  }]
  return {
    toolName: PROFILE_OFFER_TOOL,
    risk: 'ask',
    asker: 'Profile',
    questions,
    profileOffer: { id: record.id, section: record.section, text: record.text },
  }
}

/** Read the owner-verified decision out of a resolved durable card. */
export function profileOfferDecision(result, ownerUid) {
  return learnedDecisionFromCard(result, ownerUid, [...PROFILE_OFFER_LABELS],
    (value) => value?.answers?.[PROFILE_OFFER_QUESTION_ID]?.answers)
}

/** Pending proposals with no live card yet. Keeps re-raises idempotent. */
export function nextProfileOffersToRaise({ pending = [], liveCardIds = [] } = {}) {
  const live = new Set([...liveCardIds].map(String))
  return (Array.isArray(pending) ? pending : []).filter((record) =>
    record?.id && record.status === 'pending' && record.room && !live.has(String(record.id)))
}

export function createProfileOfferStore ({ file = profileOffersRoot(), now = () => Date.now(), fsImpl = fs, isAlive = defaultIsAlive } = {}) {
  const target = path.resolve(file)
  const lockPath = `${target}.lock`
  const writeAtomic = (value) => {
    fsImpl.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
    const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`
    fsImpl.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
    fsImpl.renameSync(tmp, target)
  }
  const withLock = (fn) => {
    fsImpl.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
    const deadline = Date.now() + 3000
    let fd = null
    while (fd === null) {
      try { fd = fsImpl.openSync(lockPath, 'wx', 0o600) } catch (error) {
        if (error?.code !== 'EEXIST') throw error
        try { if (Date.now() - fsImpl.statSync(lockPath).mtimeMs > 10_000) fsImpl.rmSync(lockPath, { force: true }) } catch { /* raced */ }
        if (Date.now() > deadline) throw new Error('profile-offer store is busy; retry')
        sleepSync(25)
      }
    }
    try { return fn() } finally {
      try { fsImpl.closeSync(fd) } catch { /* noop */ }
      try { fsImpl.rmSync(lockPath, { force: true }) } catch { /* noop */ }
    }
  }
  const read = () => {
    try {
      const value = JSON.parse(fsImpl.readFileSync(target, 'utf8'))
      return { version: 1, offers: Array.isArray(value?.offers) ? value.offers.filter((item) => item && typeof item === 'object' && item.id) : [] }
    } catch { return { version: 1, offers: [] } }
  }
  const write = (state) => writeAtomic({ version: 1, offers: state.offers })
  const expired = (record, at) => {
    const created = Number(record?.createdAt)
    return Number.isFinite(created) && created <= at - PROFILE_OFFER_TTL_MS
  }
  const pruneState = (state, at = now()) => {
    const before = state.offers.length
    state.offers = state.offers.filter((record) => !(record.status === 'pending' && expired(record, at)))
    return before - state.offers.length
  }
  const recoverState = (state, { at = now(), maxClaimMs = PROFILE_OFFER_CLAIM_LEASE_MS, alive = isAlive } = {}) => {
    let released = 0
    for (const record of state.offers) {
      if (record.status !== 'resolving') continue
      const pidAlive = record.resolvingPid != null && alive(record.resolvingPid)
      const claimAge = at - (Number(record.resolvingAt) || 0)
      if (!pidAlive || !Number.isFinite(claimAge) || claimAge > maxClaimMs) {
        record.status = 'pending'
        delete record.resolvingPid
        delete record.resolvingAt
        released += 1
      }
    }
    return released
  }
  const visiblePending = (state, { room = null, ownerUid = '', at = now() } = {}) => {
    if (!validOwner(ownerUid)) return []
    return state.offers.filter((record) =>
      record.status === 'pending' &&
      String(record.ownerUid || '') === String(ownerUid) &&
      (room == null || String(record.room) === String(room)) &&
      !expired(record, at))
  }

  const store = {
    file: target,
    /** Every record, any status/owner (copies). Internal/debug only. */
    list: () => read().offers.map((item) => ({ ...item })),
    /** Pending records for one account, optionally one room. */
    pending: (ownerUid) => visiblePending(read(), { ownerUid }).map((item) => ({ ...item })),
    pendingForRoom: (room, ownerUid) => visiblePending(read(), { room, ownerUid }).map((item) => ({ ...item })),
    get: (id) => {
      const found = read().offers.find((item) => item.id === String(id))
      return found ? { ...found } : null
    },
    /**
     * Startup/lazy recovery: return orphaned 'resolving' claims to pending, but
     * never release a claim whose process is alive and still within the lease.
     * Expired pending offers are pruned in the same pass.
     */
    recoverOrphans: ({ maxClaimMs = PROFILE_OFFER_CLAIM_LEASE_MS } = {}) => withLock(() => {
      const at = now()
      const state = read()
      const released = recoverState(state, { at, maxClaimMs })
      const removed = pruneState(state, at)
      if (released || removed) write(state)
      return { ok: true, released, expired: removed }
    }),
    /** Persist a new proposal as pending. An identical pending line is reused. */
    propose: (input = {}, { room = null, terminal = null, runtime = null, ownerUid = null } = {}) => withLock(() => {
      const normalized = normalizeProfileProposal(input)
      if (!normalized.ok) return normalized
      if (!validOwner(ownerUid)) return { ok: false, code: 'owner_required', message: 'The profile owner could not be verified for this proposal.' }
      if (!validRoom(room)) return { ok: false, code: 'room_required', message: 'A room is required for a profile proposal.' }
      const at = now()
      const state = read()
      const maintained = recoverState(state, { at }) + pruneState(state, at)
      const duplicate = state.offers.find((item) =>
        (item.status === 'pending' || item.status === 'resolving') &&
        String(item.ownerUid || '') === String(ownerUid) &&
        String(item.room || '') === String(room) &&
        sectionName(item.section).toLowerCase() === normalized.section.toLowerCase() &&
        oneLine(item.text, PROFILE_ITEM_MAX_CHARS).toLowerCase() === normalized.text.toLowerCase())
      if (duplicate) {
        if (maintained) write(state)
        return { ok: true, duplicate: true, record: { ...duplicate } }
      }
      const roomPending = state.offers.filter((item) =>
        item.status === 'pending' && String(item.ownerUid || '') === String(ownerUid) && String(item.room || '') === String(room)).length
      if (roomPending >= PROFILE_OFFER_PENDING_MAX) {
        if (maintained) write(state)
        return { ok: false, code: 'too_many_pending', message: `this room already has ${PROFILE_OFFER_PENDING_MAX} pending profile offers; answer or dismiss one first` }
      }
      const record = {
        id: randomUUID().slice(0, 12),
        section: normalized.section,
        text: normalized.text,
        reason: normalized.reason,
        ownerUid: String(ownerUid),
        room: String(room),
        terminal: terminal == null ? null : String(terminal),
        runtime: runtime == null ? null : String(runtime),
        status: 'pending',
        createdAt: at,
      }
      state.offers.push(record)
      write(state)
      return { ok: true, record: { ...record } }
    }),
    /** Atomically take ownership of the single write for a Remember tap. */
    claim: (id, { ownerUid = '', pid = process.pid } = {}) => withLock(() => {
      const state = read()
      const record = state.offers.find((item) => item.id === String(id))
      if (!record) return { ok: false, code: 'not_found' }
      if (!validOwner(ownerUid) || String(record.ownerUid || '') !== String(ownerUid)) return { ok: false, code: 'owner_mismatch' }
      if (record.status !== 'pending') return { ok: false, code: 'not_pending' }
      record.status = 'resolving'
      record.resolvingPid = Number(pid)
      record.resolvingAt = now()
      write(state)
      return { ok: true, record: { ...record } }
    }),
    /** A failed write returns the record to pending so the card can return. */
    release: (id, { ownerUid = '', pid = null } = {}) => withLock(() => {
      const state = read()
      const record = state.offers.find((item) => item.id === String(id))
      if (!record) return { ok: false, code: 'not_found' }
      if (!validOwner(ownerUid) || String(record.ownerUid || '') !== String(ownerUid)) return { ok: false, code: 'owner_mismatch' }
      if (record.status !== 'resolving') return { ok: false, code: 'not_resolving' }
      if (pid != null && Number(record.resolvingPid) !== Number(pid)) return { ok: false, code: 'claim_mismatch' }
      record.status = 'pending'
      delete record.resolvingPid
      delete record.resolvingAt
      write(state)
      return { ok: true, record: { ...record } }
    }),
    /** Remember succeeded: the pending proposal is done. */
    finish: (id, { ownerUid = '' } = {}) => withLock(() => {
      const state = read()
      const record = state.offers.find((item) => item.id === String(id))
      if (!record) return { ok: false, code: 'not_found' }
      if (!validOwner(ownerUid) || String(record.ownerUid || '') !== String(ownerUid)) return { ok: false, code: 'owner_mismatch' }
      state.offers = state.offers.filter((item) => item.id !== String(id))
      write(state)
      return { ok: true }
    }),
    /**
     * One person-sent turn settled while these offers' cards were showing. Counts
     * the turn on each and removes those that reached the limit. Returns the
     * removed ids; a record mid-write ('resolving') is never counted or removed.
     */
    countTurn: (ids = [], { ownerUid = '', maxTurns = PROFILE_OFFER_MAX_TURNS } = {}) => {
      const wanted = new Set([...ids].map(String))
      if (!wanted.size || !validOwner(ownerUid)) return []
      return withLock(() => {
        const state = read()
        const dropped = []
        let counted = 0
        for (const record of state.offers) {
          if (!wanted.has(String(record.id)) || record.status !== 'pending' || String(record.ownerUid || '') !== String(ownerUid)) continue
          record.turnsShown = (Number(record.turnsShown) || 0) + 1
          counted += 1
          if (record.turnsShown >= maxTurns) dropped.push(String(record.id))
        }
        if (dropped.length) state.offers = state.offers.filter((item) => !dropped.includes(String(item.id)))
        if (counted) write(state)
        return dropped
      })
    },
    /** Explicit Not now: discard the proposal. */
    discard: (id, { ownerUid = '' } = {}) => withLock(() => {
      const state = read()
      const record = state.offers.find((item) => item.id === String(id))
      if (!record) return { ok: false, code: 'not_found' }
      if (!validOwner(ownerUid) || String(record.ownerUid || '') !== String(ownerUid)) return { ok: false, code: 'owner_mismatch' }
      if (record.status !== 'pending') return { ok: false, code: 'not_pending' }
      state.offers = state.offers.filter((item) => item.id !== String(id))
      write(state)
      return { ok: true }
    }),
  }
  return store
}

/**
 * Apply one resolved card answer. Pure over the injected store and edit call so
 * the bridge, guest-tap, Not-now, failure, and double-tap rules are unit-testable.
 * Returns one of:
 *   { action: 'saved', event, profile, by, changed }
 *   { action: 'discarded', by }
 *   { action: 'pending', reason: 'not_owner' | 'write_failed', notice }
 *   { action: 'ignored', reason, notice }
 */
export async function resolveProfileOffer({ store, record, result, ownerUid, editProfile } = {}) {
  if (!store || !record?.id) return { action: 'ignored', reason: 'missing_record', notice: null }
  // Records belong to the account that proposed them. A relinked host must
  // neither show nor save another account's private line.
  if (!validOwner(ownerUid) || String(record.ownerUid || '') !== String(ownerUid)) {
    return { action: 'ignored', reason: 'account_mismatch', notice: null }
  }
  const decided = profileOfferDecision(result, ownerUid)
  if (!decided.picked) {
    // Withdrawn cards (turn end, stop, close) carry no answer: stay silent and
    // leave the proposal pending. Only an explicit Not now discards it.
    return {
      action: 'ignored',
      reason: decided.reason,
      notice: decided.reason === 'no answer' ? null : `Profile offer not applied: ${decided.reason}. Nothing changed.`,
    }
  }
  if (!decided.owner) {
    return {
      action: 'pending',
      reason: 'not_owner',
      notice: 'Only the account running this bridge can change the profile. The offer stays pending.',
    }
  }
  if (decided.picked === 'Not now') {
    store.discard(record.id, { ownerUid })
    return { action: 'discarded', by: decided.by }
  }
  const claimed = store.claim(record.id, { ownerUid })
  if (!claimed.ok) return { action: 'ignored', reason: claimed.code || 'not_pending', notice: null }
  let payload
  try {
    payload = await editProfile({ op: 'add', section: record.section, text: record.text, reason: record.reason })
  } catch (error) {
    store.release(record.id, { ownerUid })
    return {
      action: 'pending',
      reason: 'write_failed',
      notice: `Couldn’t save the profile line: ${String(error?.message || error).slice(0, 200)}. The offer stays pending.`,
      error,
    }
  }
  store.finish(record.id, { ownerUid })
  const profile = payload?.profile || {}
  return {
    action: 'saved',
    by: decided.by,
    changed: payload?.unchanged !== true,
    profile,
    event: {
      kind: 'profile-saved',
      section: record.section,
      text: record.text,
      revision: Number(profile.revision) || 0,
      ...(payload?.unchanged === true ? { unchanged: true } : {}),
    },
  }
}

/**
 * One direct update_profile save, as the room card shows it. The API names the
 * stored section and the full item text; an API without `change` falls back to
 * the request (for remove, the matched fragment is all the bridge knows).
 */
export function profileChangeFromEdit(args = {}, payload = {}) {
  const change = payload?.change || {}
  const op = PROFILE_EDIT_OPS.includes(args.op) ? args.op : 'add'
  return {
    op,
    section: sectionName(change.section || args.section),
    text: oneLine(change.text || (op === 'remove' ? args.match : args.text), PROFILE_ITEM_MAX_CHARS),
    revision: Number(payload?.profile?.revision) || 0,
  }
}

/**
 * The durable transcript event for one turn's direct saves. A single add is
 * byte-identical to the Remember card's event; `op` marks a single replace or
 * remove, and `changes` lists every edit when a turn made more than one.
 */
export function profileSavedEvent(saves = []) {
  if (!saves.length) return null
  const [first] = saves
  return {
    kind: 'profile-saved',
    section: first.section,
    text: first.text,
    revision: saves[saves.length - 1].revision,
    ...(saves.length === 1 && first.op !== 'add' ? { op: first.op } : {}),
    ...(saves.length > 1 ? { changes: saves.map(({ op, section, text }) => ({ op, section, text })) } : {}),
  }
}
