import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  PROFILE_OFFER_LABELS,
  PROFILE_OFFER_LIMITS,
  PROFILE_OFFER_MAX_TURNS,
  PROFILE_OFFER_PENDING_MAX,
  PROFILE_OFFER_QUESTION_ID,
  PROFILE_OFFER_TTL_MS,
  blockingPendingCount,
  nextProfileOffersToRaise,
  normalizeProfileProposal,
  pendingProfileOfferIds,
  planPendingDrain,
  profileEditGate,
  profileOfferCardFields,
  profileOfferDecision,
  profileOffersAdvertisedForKind,
  profileProposalGate,
  profileProposeRefusal,
  profileChangeFromEdit,
  profileSavedEvent,
  resolveProfileOffer,
  workerCompletionAllowed,
  createProfileOfferStore,
} from './profile-offers.mjs'
import { applyProfileEdit } from './personal-profile.mjs'
import { createPermNotifier } from './agent-notify.mjs'

const OWNER = 'owner-uid-1'
const OTHER = 'owner-uid-2'
const GUEST = 'guest-uid-2'
const ROOM = 'ROOM1'
const proposal = { section: 'Preferences', text: 'Prefers short, direct answers', reason: 'Settled communication preference that stays stable for months' }
const tmpStore = (options = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-profile-offers-'))
  return { dir, store: createProfileOfferStore({ file: path.join(dir, 'offers.json'), ...options }) }
}
const propose = (store, overrides = {}, options = {}) => store.propose({ ...proposal, ...overrides }, { room: ROOM, terminal: 'term-1', runtime: 'claude', ownerUid: OWNER, ...options })
const answer = (label, responder = { id: OWNER, name: 'Maks' }) => ({
  decision: `answer:${label}`,
  answers: { [PROFILE_OFFER_QUESTION_ID]: { answers: [label] } },
  responder,
})

test('proposal normalization requires section, text, and a reason', () => {
  assert.equal(normalizeProfileProposal({ section: 'Preferences', text: 'x', reason: 'why it lasts' }).ok, true)
  assert.equal(normalizeProfileProposal({ section: 'Preferences', text: 'x' }).message.includes('reason'), true)
  assert.equal(normalizeProfileProposal({ section: 'Preferences', reason: 'y' }).message.includes('text'), true)
  assert.equal(normalizeProfileProposal({ text: 'x', reason: 'y' }).message.includes('section'), true)
  const normalized = normalizeProfileProposal({ section: '##  Preferences ', text: '  Prefers   short answers ', reason: '  stable   for months ' })
  assert.deepEqual({ section: normalized.section, text: normalized.text, reason: normalized.reason }, { section: 'Preferences', text: 'Prefers short answers', reason: 'stable for months' })
})

test('limits: 2 direct adds, 5 total edits, 2 proposals per turn', () => {
  assert.deepEqual(PROFILE_OFFER_LIMITS, { proposalsPerTurn: 2, directAddsPerTurn: 2, totalEditsPerTurn: 5 })
  assert.equal(profileEditGate({ op: 'add', adds: 1, edits: 1 }).ok, true)
  const addBlocked = profileEditGate({ op: 'add', adds: 2, edits: 2 })
  assert.equal(addBlocked.ok, false)
  assert.equal(addBlocked.code, 'add_limit')
  assert.equal(profileEditGate({ op: 'remove', adds: 2, edits: 2 }).ok, true)
  assert.equal(profileEditGate({ op: 'replace', adds: 2, edits: 4 }).ok, true)
  const editBlocked = profileEditGate({ op: 'remove', adds: 0, edits: 5 })
  assert.equal(editBlocked.ok, false)
  assert.equal(editBlocked.code, 'edit_limit')
  assert.equal(profileProposalGate({ proposals: 1 }).ok, true)
  assert.equal(profileProposalGate({ proposals: 2 }).code, 'proposal_limit')
})

test('card fields carry the exact line and the two answer options, without the reason', () => {
  const { store } = tmpStore()
  const { record } = propose(store)
  const fields = profileOfferCardFields(record)
  assert.equal(fields.toolName, 'mcp__thinkpool__propose_profile')
  assert.equal(fields.risk, 'ask')
  assert.deepEqual(fields.questions[0].options.map((option) => option.label), [...PROFILE_OFFER_LABELS])
  assert.deepEqual(fields.profileOffer, { id: record.id, section: 'Preferences', text: 'Prefers short, direct answers' })
  assert.equal(JSON.stringify(fields).includes(proposal.reason), false, 'reason stays internal to history')
})

test('store persists pending proposals across instances, dedupes, and requires an owner', () => {
  const { dir, store } = tmpStore()
  assert.equal(propose(store, {}, { ownerUid: null }).code, 'owner_required')
  const first = propose(store)
  assert.equal(first.ok, true)
  assert.equal(first.record.ownerUid, OWNER)
  const again = propose(store, { text: '  prefers SHORT, direct answers ' }, { terminal: 'term-2' })
  assert.equal(again.duplicate, true)
  assert.equal(again.record.id, first.record.id)
  // A bridge restart reads the same file from a fresh store instance.
  const restarted = createProfileOfferStore({ file: path.join(dir, 'offers.json') })
  assert.deepEqual(restarted.pendingForRoom(ROOM, OWNER).map((item) => item.id), [first.record.id])
  assert.deepEqual(restarted.pendingForRoom(ROOM, OTHER), [])
  assert.deepEqual(restarted.pendingForRoom('ROOM2', OWNER), [])
  assert.deepEqual(restarted.pending(OWNER).map((item) => item.id), [first.record.id])
  assert.equal(restarted.get(first.record.id).reason, proposal.reason)
})

test('records are scoped to the account that proposed them: hidden from and unwritable by another', async () => {
  const { store } = tmpStore()
  const record = propose(store).record
  assert.deepEqual(store.pendingForRoom(ROOM, OTHER), [])
  assert.deepEqual(store.pending(OTHER), [])
  assert.equal(store.claim(record.id, { ownerUid: OTHER }).code, 'owner_mismatch')
  assert.equal(store.discard(record.id, { ownerUid: OTHER }).code, 'owner_mismatch')
  let edits = 0
  const outcome = await resolveProfileOffer({
    store, record, result: answer('Remember'), ownerUid: OTHER,
    editProfile: async () => { edits += 1; return { profile: { revision: 2 } } },
  })
  assert.equal(outcome.action, 'ignored')
  assert.equal(outcome.reason, 'account_mismatch')
  assert.equal(edits, 0, 'another account must never write to its own profile from this record')
  assert.equal(store.get(record.id).status, 'pending')
  // The real owner still resolves it.
  const saved = await resolveProfileOffer({
    store, record, result: answer('Remember'), ownerUid: OWNER,
    editProfile: async () => { edits += 1; return { profile: { revision: 2 } } },
  })
  assert.equal(saved.action, 'saved')
  assert.equal(edits, 1)
})

test('pending cap is per room and old pending offers expire after 30 days', () => {
  let clock = 1_700_000_000_000
  const { store } = tmpStore({ now: () => clock })
  for (let i = 0; i < PROFILE_OFFER_PENDING_MAX; i += 1) {
    assert.equal(propose(store, { text: `Fact number ${i}` }).ok, true)
  }
  const blocked = propose(store, { text: 'One too many' })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'too_many_pending')
  // A different room on the same account still has its own budget.
  const otherRoom = propose(store, { text: 'Other room fact' }, { room: 'ROOM2' })
  assert.equal(otherRoom.ok, true)
  // A different account is unaffected too. Propose it 15 days later so account
  // age differs from the first batch.
  clock += 15 * 24 * 60 * 60 * 1000
  const otherAccount = propose(store, { text: 'Other owner fact' }, { ownerUid: OTHER })
  assert.equal(otherAccount.ok, true)
  // At 29 days from the first batch the offers are still pending; past 30 they expire.
  clock += PROFILE_OFFER_TTL_MS - 15 * 24 * 60 * 60 * 1000 - 60_000
  assert.equal(store.pendingForRoom(ROOM, OWNER).length, PROFILE_OFFER_PENDING_MAX)
  clock += 120_000
  assert.deepEqual(store.pendingForRoom(ROOM, OWNER), [])
  assert.deepEqual(store.pendingForRoom('ROOM2', OWNER), [])
  assert.equal(store.pendingForRoom(ROOM, OTHER).length, 1, 'a newer record from another account is still pending')
  const fresh = propose(store, { text: 'Fact number 0' })
  assert.equal(fresh.ok, true)
  assert.equal(fresh.duplicate, undefined, 'an expired line can be proposed again as a new record')
})

test('restart recovery returns orphaned resolving claims to pending, never a live claim', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-profile-offers-recover-'))
  const file = path.join(dir, 'offers.json')
  const dead = createProfileOfferStore({ file, isAlive: () => false })
  const record = propose(dead).record
  assert.equal(dead.claim(record.id, { ownerUid: OWNER, pid: 424242 }).ok, true)
  assert.equal(dead.get(record.id).status, 'resolving')
  assert.deepEqual(dead.pendingForRoom(ROOM, OWNER), [], 'a resolving claim is not listed')
  // A fresh bridge process starts while the old pid is dead: recover to pending.
  const restarted = createProfileOfferStore({ file, isAlive: () => false })
  assert.deepEqual(restarted.recoverOrphans(), { ok: true, released: 1, expired: 0 })
  assert.equal(restarted.get(record.id).status, 'pending')
  assert.deepEqual(restarted.pendingForRoom(ROOM, OWNER).map((item) => item.id), [record.id])
  // A repeat Remember is safe: the profile edit reports an identical line as unchanged.
  const once = applyProfileEdit('# About me\n', { op: 'add', section: 'Preferences', text: record.text })
  const twice = applyProfileEdit(once.body, { op: 'add', section: 'Preferences', text: record.text, reason: record.reason })
  assert.equal(twice.unchanged, true)
  const saved = await resolveProfileOffer({
    store: restarted, record, result: answer('Remember'), ownerUid: OWNER,
    editProfile: async (edit) => {
      const result = applyProfileEdit(once.body, edit)
      return { profile: { revision: 3 }, unchanged: result.unchanged, summary: result.summary }
    },
  })
  assert.equal(saved.action, 'saved')
  assert.equal(saved.event.unchanged, true)

  // A claim held by a LIVE process is left alone while its lease is fresh.
  let clock = 10_000
  const liveFile = path.join(dir, 'live.json')
  const live = createProfileOfferStore({ file: liveFile, now: () => clock, isAlive: () => true })
  const liveRecord = propose(live).record
  assert.equal(live.claim(liveRecord.id, { ownerUid: OWNER, pid: 777 }).ok, true)
  const observer = createProfileOfferStore({ file: liveFile, now: () => clock, isAlive: () => true })
  assert.deepEqual(observer.recoverOrphans(), { ok: true, released: 0, expired: 0 })
  assert.equal(observer.get(liveRecord.id).status, 'resolving')
  assert.deepEqual(observer.pendingForRoom(ROOM, OWNER), [])
  // Once the claim lease is stale, even a live-looking pid is recovered.
  clock += 11 * 60 * 1000
  assert.equal(observer.recoverOrphans().released, 1)
  assert.equal(observer.get(liveRecord.id).status, 'pending')
})

test('re-raise skips live cards, ignores resolving records, and only returns pending records', () => {
  const { store } = tmpStore()
  const a = propose(store, { text: 'First fact' }).record
  const b = propose(store, { text: 'Second fact' }).record
  assert.deepEqual(nextProfileOffersToRaise({ pending: store.pendingForRoom(ROOM, OWNER), liveCardIds: [a.id] }).map((r) => r.id), [b.id])
  assert.equal(store.claim(a.id, { ownerUid: OWNER }).ok, true)
  assert.deepEqual(nextProfileOffersToRaise({ pending: store.pendingForRoom(ROOM, OWNER), liveCardIds: [] }).map((r) => r.id), [b.id])
})

test('Remember writes the shown line once with its reason; Not now discards silently', async () => {
  const { store } = tmpStore()
  const record = propose(store).record
  const calls = []
  const editProfile = async (edit) => { calls.push(edit); return { profile: { revision: 8 } } }
  const saved = await resolveProfileOffer({ store, record, result: answer('Remember'), ownerUid: OWNER, editProfile })
  assert.equal(saved.action, 'saved')
  assert.deepEqual(calls, [{ op: 'add', section: 'Preferences', text: 'Prefers short, direct answers', reason: proposal.reason }])
  assert.deepEqual(saved.event, { kind: 'profile-saved', section: 'Preferences', text: 'Prefers short, direct answers', revision: 8 })
  assert.equal(store.get(record.id), null, 'the resolved proposal is finished')

  const other = propose(store, { text: 'Another fact' }).record
  const calls2 = []
  const discarded = await resolveProfileOffer({ store, record: other, result: answer('Not now'), ownerUid: OWNER, editProfile: async (edit) => { calls2.push(edit) } })
  assert.equal(discarded.action, 'discarded')
  assert.equal(calls2.length, 0, 'Not now never writes')
  assert.equal(store.get(other.id), null, 'Not now discards the proposal')
})

test('a drained or withdrawn card (no answer) stays silent and keeps the proposal pending', async () => {
  const { store } = tmpStore()
  const record = propose(store).record
  let edits = 0
  for (const result of [null, { decision: 'deny', answers: {}, responder: null }, { decision: 'timeout', answers: {}, responder: null }]) {
    const outcome = await resolveProfileOffer({ store, record, result, ownerUid: OWNER, editProfile: async () => { edits += 1 } })
    assert.equal(outcome.action, 'ignored')
    assert.equal(outcome.reason, 'no answer')
    assert.equal(outcome.notice, null)
  }
  assert.equal(edits, 0)
  assert.equal(store.get(record.id)?.status, 'pending')
})

test('a guest tap writes nothing and leaves the proposal pending', async () => {
  const { store } = tmpStore()
  const record = propose(store).record
  let edits = 0
  const outcome = await resolveProfileOffer({
    store, record, result: answer('Remember', { id: GUEST, name: 'Conrad' }), ownerUid: OWNER,
    editProfile: async () => { edits += 1 },
  })
  assert.equal(outcome.action, 'pending')
  assert.equal(outcome.reason, 'not_owner')
  assert.match(outcome.notice, /Only the account running this bridge/)
  assert.equal(edits, 0)
  assert.equal(store.get(record.id)?.status, 'pending')
})

test('an unrecognized or non-owner Not now answer does not discard the proposal', async () => {
  const { store } = tmpStore()
  const record = propose(store).record
  const garbage = await resolveProfileOffer({ store, record, result: { decision: 'answer:Maybe', answers: { [PROFILE_OFFER_QUESTION_ID]: { answers: ['Maybe'] } }, responder: { id: OWNER, name: 'Maks' } }, ownerUid: OWNER, editProfile: async () => {} })
  assert.equal(garbage.action, 'ignored')
  assert.match(garbage.notice, /unrecognized answer/)
  const guestDiscard = await resolveProfileOffer({ store, record, result: answer('Not now', { id: GUEST, name: 'Conrad' }), ownerUid: OWNER, editProfile: async () => {} })
  assert.equal(guestDiscard.action, 'pending')
  assert.equal(store.get(record.id)?.status, 'pending')
})

test('a failed write reports the failure and returns the proposal to pending for a retry', async () => {
  const { store } = tmpStore()
  const record = propose(store).record
  const outcome = await resolveProfileOffer({
    store, record, result: answer('Remember'), ownerUid: OWNER,
    editProfile: async () => { throw new Error('profile service offline') },
  })
  assert.equal(outcome.action, 'pending')
  assert.equal(outcome.reason, 'write_failed')
  assert.match(outcome.notice, /profile service offline/)
  assert.equal(outcome.event, undefined, 'no Memory saved event when the write failed')
  assert.equal(store.get(record.id)?.status, 'pending')
  // The pending record can be remembered again and writes exactly once.
  let edits = 0
  const retried = await resolveProfileOffer({ store, record, result: answer('Remember'), ownerUid: OWNER, editProfile: async () => { edits += 1; return { profile: { revision: 5 } } } })
  assert.equal(retried.action, 'saved')
  assert.equal(edits, 1)
  assert.equal(store.get(record.id), null)
})

test('no double write: a second Remember for the same proposal does nothing', async () => {
  const { store } = tmpStore()
  const record = propose(store).record
  let edits = 0
  const editProfile = async () => { edits += 1; await new Promise((resolve) => setTimeout(resolve, 5)); return { profile: { revision: 9 } } }
  const [first, second] = await Promise.all([
    resolveProfileOffer({ store, record, result: answer('Remember'), ownerUid: OWNER, editProfile }),
    resolveProfileOffer({ store, record, result: answer('Remember'), ownerUid: OWNER, editProfile }),
  ])
  assert.equal(edits, 1, 'exactly one profile write')
  assert.deepEqual([first.action, second.action].sort(), ['ignored', 'saved'])
  const third = await resolveProfileOffer({ store, record, result: answer('Remember'), ownerUid: OWNER, editProfile })
  assert.equal(third.action, 'ignored')
  assert.equal(edits, 1)
})

test('owner decision parsing accepts merged two-member answers with the responder prefix', () => {
  const merged = {
    decision: 'answer:Prefs: Remember',
    answers: { [PROFILE_OFFER_QUESTION_ID]: { answers: ['Maks · Remember', 'Conrad · Not now'] } },
    responder: { id: OWNER, name: 'Maks' },
  }
  const decided = profileOfferDecision(merged, OWNER)
  assert.equal(decided.picked, 'Remember')
  assert.equal(decided.owner, true)
  assert.equal(profileOfferDecision(answer('Remember'), 'someone-else').owner, false)
})

test('a live offer card survives soft drains with the same id and is never re-raised', () => {
  const { store } = tmpStore()
  const record = propose(store).record
  const cardId = `profile-offer:${record.id}:abc123`
  const calls = []
  const offerEntry = { resolve: (value) => calls.push(['offer', value]), payload: { term: 'term-1', id: cardId, ...profileOfferCardFields(record) } }
  const toolEntry = { resolve: (value) => calls.push(['tool', value]), payload: { term: 'term-1', id: 'tool-card', toolName: 'Bash', risk: 'medium' } }
  const pending = new Map([['tool-card', toolEntry], [cardId, offerEntry]])

  // Turn 1 settles: the tool card drains, the offer stays with the same id.
  const firstSettle = planPendingDrain(pending, { keepProfileOffers: true })
  assert.deepEqual(firstSettle.drainedIds, ['tool-card'])
  assert.deepEqual(firstSettle.keptIds, [cardId])
  pending.delete('tool-card')
  assert.equal(pending.get(cardId), offerEntry, 'the exact same pending entry and id remain')

  // Turn 2 settles later: nothing to drain, the offer still survives.
  const secondSettle = planPendingDrain(pending, { keepProfileOffers: true })
  assert.deepEqual(secondSettle.drainedIds, [])
  assert.deepEqual(secondSettle.keptIds, [cardId])
  assert.equal(pending.get(cardId), offerEntry)

  // With a live card present, the pending proposal must not be raised again.
  const live = pendingProfileOfferIds(new Map([['term-1', { pending }]]))
  assert.deepEqual([...live], [record.id])
  assert.deepEqual(nextProfileOffersToRaise({ pending: store.pendingForRoom(ROOM, OWNER), liveCardIds: [...live] }), [])
  assert.equal(calls.length, 0, 'no drain resolved the offer')

  // Closing the lane (keepProfileOffers false) withdraws the offer card.
  const closeDrain = planPendingDrain(pending, { keepProfileOffers: false })
  assert.deepEqual(closeDrain.keptIds, [])
  assert.deepEqual(closeDrain.drainedIds, [cardId])
  // And without a live card the still-pending proposal becomes raisable again.
  assert.deepEqual(nextProfileOffersToRaise({ pending: store.pendingForRoom(ROOM, OWNER), liveCardIds: [] }).map((r) => r.id), [record.id])
})

test('soft drains keep the offer notification armed, never re-arm it, and fire it once', () => {
  let timerSeq = 0
  const timers = new Map()
  const arms = []
  const fired = []
  const retracted = []
  const notifier = createPermNotifier({
    graceMs: 20_000,
    onArm: (id) => arms.push(id),
    onFire: (id) => fired.push(id),
    onRetract: (id) => retracted.push(id),
    setTimer: (fn) => { timerSeq += 1; timers.set(timerSeq, fn); return timerSeq },
    clearTimer: (id) => { timers.delete(id) },
  })
  const offer = { payload: { profileOffer: { id: 'offer-1' } } }
  const tool = { payload: { toolName: 'Bash' } }
  notifier.arm('card-offer', offer)
  notifier.arm('card-tool', tool)
  // Several turn-end drains: only the blocking tool card is cleared; the offer
  // notification stays armed. Replays/attempts to arm the live id are no-ops.
  for (let i = 0; i < 3; i += 1) notifier.clearAll({ keep: new Set(['card-offer']) })
  notifier.arm('card-offer', offer)
  assert.deepEqual(arms, ['card-offer', 'card-tool'])
  assert.deepEqual(retracted, [], 'nothing had fired yet, so no banner needed retracting')
  assert.equal(notifier.size(), 1, 'the offer is still armed; the tool card is gone')
  assert.equal(timers.size, 1)
  for (const fire of [...timers.values()]) fire()
  assert.deepEqual(fired, ['card-offer'], 'fires at most once per raise')
  // Clearing with no keep set (lane close) retracts the fired offer and clears it.
  notifier.clearAll()
  assert.deepEqual(retracted, ['card-offer'])
  assert.equal(notifier.size(), 0)
})

test('an offer waiting never blocks worker continuations or lane busy checks', () => {
  const pending = new Map([['profile-offer:o1:abc', { payload: { profileOffer: { id: 'o1' } } }]])
  assert.equal(blockingPendingCount(pending), 0)
  assert.equal(workerCompletionAllowed({ busy: false, pending }), true, 'continuation allowed while only an offer waits')
  assert.equal(workerCompletionAllowed({ busy: true, pending }), false, 'a running turn still blocks')
  pending.set('tool-card', { payload: { toolName: 'Bash', risk: 'medium' } })
  assert.equal(blockingPendingCount(pending), 1)
  assert.equal(workerCompletionAllowed({ busy: false, pending }), false, 'a real permission card still blocks')
  assert.equal(blockingPendingCount(null), 0)
})

test('propose_profile is Assistant-room only, and unknown room kind is not available', () => {
  assert.equal(profileOffersAdvertisedForKind('assistant'), true)
  assert.equal(profileOffersAdvertisedForKind('coding'), false, 'a known coding room does not advertise it')
  assert.equal(profileOffersAdvertisedForKind(null), true, 'unknown kind still advertises; the handler refuses until known')
  assert.equal(profileProposeRefusal({ kind: 'coding' }).code, 'coding_room')
  assert.equal(profileProposeRefusal({ kind: null }).code, 'room_kind_unknown')
  assert.equal(profileProposeRefusal({ kind: 'assistant', mode: 'plan' }).code, 'plan_mode')
  assert.equal(profileProposeRefusal({ kind: 'assistant', flowRole: 'builder' }).code, 'lane_ineligible')
  assert.equal(profileProposeRefusal({ kind: 'assistant', flowSessionId: 'flow-1' }).code, 'lane_ineligible')
  assert.equal(profileProposeRefusal({ kind: 'assistant', sliceType: 'review' }).code, 'lane_ineligible')
  assert.equal(profileProposeRefusal({ kind: 'assistant', scheduled: true }).code, 'lane_ineligible')
  assert.equal(profileProposeRefusal({ kind: 'assistant', spawnedBy: 'parent-1' }).code, 'lane_ineligible')
  assert.equal(profileProposeRefusal({ kind: 'assistant', mode: 'default' }), null)
})

test('direct saves build the Memory saved event: one add matches a Remember save', () => {
  const add = profileChangeFromEdit(
    { op: 'add', section: 'preferences', text: ' No  spoilers ' },
    { profile: { revision: 9 }, change: { op: 'add', section: 'Preferences', text: 'No spoilers' } },
  )
  assert.deepEqual(profileSavedEvent([add]), { kind: 'profile-saved', section: 'Preferences', text: 'No spoilers', revision: 9 })
  const removed = profileChangeFromEdit(
    { op: 'remove', section: 'Goals', match: 'marathon' },
    { profile: { revision: 10 }, change: { op: 'remove', section: 'Goals', text: 'Run a marathon by 2027' } },
  )
  assert.deepEqual(profileSavedEvent([removed]), { kind: 'profile-saved', section: 'Goals', text: 'Run a marathon by 2027', revision: 10, op: 'remove' })
  assert.deepEqual(profileSavedEvent([add, removed]), {
    kind: 'profile-saved', section: 'Preferences', text: 'No spoilers', revision: 10,
    changes: [{ op: 'add', section: 'Preferences', text: 'No spoilers' }, { op: 'remove', section: 'Goals', text: 'Run a marathon by 2027' }],
  })
  assert.equal(profileSavedEvent([]), null)
})

test('an API that does not report the change falls back to the request', () => {
  assert.deepEqual(profileChangeFromEdit({ op: 'replace', section: '## Health', match: 'old', text: 'Weight: 80 kg' }, { profile: { revision: 3 } }),
    { op: 'replace', section: 'Health', text: 'Weight: 80 kg', revision: 3 })
  assert.equal(profileChangeFromEdit({ op: 'remove', section: 'Goals', match: 'marathon' }, {}).text, 'marathon')
})

test('an offer ignored for 5 person turns is dropped, and a restart does not reset the count', () => {
  const { dir, store } = tmpStore()
  const { record } = propose(store)
  const newer = propose(store, { text: 'Lives in Vilnius' }).record
  assert.equal(PROFILE_OFFER_MAX_TURNS, 5)
  for (let turn = 1; turn <= 3; turn += 1) assert.deepEqual(store.countTurn([record.id], { ownerUid: OWNER }), [])
  const restarted = createProfileOfferStore({ file: path.join(dir, 'offers.json') })
  assert.deepEqual(restarted.countTurn([record.id, newer.id], { ownerUid: OWNER }), [], 'turn 4 keeps it')
  assert.equal(restarted.pendingForRoom(ROOM, OWNER).length, 2)
  assert.deepEqual(restarted.countTurn([record.id, newer.id], { ownerUid: OWNER }), [record.id], 'turn 5 drops only the ignored one')
  assert.deepEqual(restarted.pendingForRoom(ROOM, OWNER).map((item) => item.id), [newer.id])
  assert.equal(propose(restarted).duplicate, undefined, 'a dropped line can be proposed again later')
})

test('the turn count never touches another account, a live write, or an offer with no card', () => {
  const { store } = tmpStore()
  const { record } = propose(store)
  const uncarded = propose(store, { text: 'No card showing' }).record
  for (let i = 0; i < 6; i += 1) assert.deepEqual(store.countTurn([record.id], { ownerUid: OTHER }), [])
  assert.equal(store.get(record.id).turnsShown, undefined)
  store.claim(record.id, { ownerUid: OWNER })
  for (let i = 0; i < 6; i += 1) assert.deepEqual(store.countTurn([record.id], { ownerUid: OWNER }), [])
  assert.equal(store.get(record.id).status, 'resolving')
  assert.equal(store.get(uncarded.id).turnsShown, undefined)
  assert.deepEqual(store.countTurn([], { ownerUid: OWNER }), [])
})
