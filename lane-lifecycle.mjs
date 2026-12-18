import { classifyCodeEvent } from './code-event-contract.mjs'
import { isSafeContinuationProjection } from './lane-continuation.mjs'

// This file ships in the standalone thinkpool-pair tarball. Keep the canonical
// vocabulary here rather than importing from ../src (which is not packaged).
// The browser-side module re-exports these constants from this file.
export const LIFECYCLE_STATE = Object.freeze({
  WORKING: 'Working', BLOCKED: 'Blocked', FAILED: 'Failed', DONE: 'Done', CANCELED: 'Canceled',
})
export const BLOCKED_REASON = Object.freeze({
  NEEDS_DECISION: 'needs_decision', NEEDS_INPUT: 'needs_input', DEPENDENCY: 'dependency',
  OFFLINE: 'offline', STALLED: 'stalled', UNKNOWN_GAP: 'unknown_gap',
  VERIFICATION_REQUIRED: 'verification_required',
})

const TERMINAL = new Set([LIFECYCLE_STATE.FAILED, LIFECYCLE_STATE.DONE, LIFECYCLE_STATE.CANCELED])
const RESULT_CANCELED = new Set(['aborted', 'cancelled', 'canceled', 'interrupted'])

export function canTransitionLifecycle (from, to, { beginsNewWork = false } = {}) {
  if (!from || from === to) return true
  if (TERMINAL.has(from)) return beginsNewWork && to === LIFECYCLE_STATE.WORKING
  return from === LIFECYCLE_STATE.WORKING || from === LIFECYCLE_STATE.BLOCKED
}

export function transitionLifecycle (current, next, opts = {}) {
  if (!canTransitionLifecycle(current?.state, next?.state, opts)) {
    if (opts.strict !== false) throw new TypeError(`Illegal lifecycle transition: ${current?.state} -> ${next?.state}`)
    return current
  }
  return { ...next, rawStatus: next.rawStatus ?? current?.rawStatus ?? null }
}

// JSON.stringify's array replacer applies at every nesting level. The previous
// implementation therefore discarded nested assistant blocks/payload fields and
// could treat two conflicting events as identical. Sort every object recursively
// so replay identity compares the complete event, not a top-level silhouette.
const stableEventShape = (event) => JSON.stringify(event, (_key, value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
})

// Replay identity is two-dimensional: cid identifies the optimistic/live event and
// seq identifies its durable position. A conflict in either dimension is evidence
// of a split/restarted stream, never a reason to choose whichever array order arrived.
const normalizeReplayEvents = (events) => {
  const input = Array.isArray(events) ? events : []
  const allSequenced = input.every((event) => Number.isFinite(event?.seq))
  const ordered = input
    .map((event, sourceIndex) => ({ event, shape: stableEventShape(event), sourceIndex }))
    .sort((a, b) => {
      // Old/current optimistic transcript events can legitimately have no seq.
      // Their array position is the only boundary order; lexical kind sorting
      // can move a `you` event after its aborted `result` and resurrect a turn.
      if (!allSequenced) return a.sourceIndex - b.sourceIndex
      if (a.event.seq !== b.event.seq) return a.event.seq - b.event.seq
      const at = Number(a.event?.ts) || 0, bt = Number(b.event?.ts) || 0
      if (at !== bt) return at - bt
      return String(a.event?.cid || '').localeCompare(String(b.event?.cid || '')) || a.shape.localeCompare(b.shape)
    })
  const cids = new Map()
  const seqs = new Map()
  const out = []
  const conflicts = []
  for (const item of ordered) {
    const { event, shape } = item
    const cid = typeof event?.cid === 'string' && event.cid ? event.cid : null
    const seq = Number.isFinite(event?.seq) ? event.seq : null
    const cidPrior = cid ? cids.get(cid) : null
    const seqPrior = seq != null ? seqs.get(seq) : null
    if (cidPrior || seqPrior) {
      const prior = cidPrior || seqPrior
      if (prior.shape !== shape) conflicts.push({ cid, seq, priorCid: prior.cid, priorSeq: prior.seq })
      continue
    }
    const record = { cid, seq, shape }
    if (cid) cids.set(cid, record)
    if (seq != null) seqs.set(seq, record)
    out.push(event)
  }
  return { events: out, conflicts }
}

const base = (state, reason = null, extra = {}) => ({ state, reason, phase: null, freshness: 'current', transport: 'online', rawStatus: null, verified: false, ...extra })

export function projectLaneLifecycle ({
  events = [], busy = false, pendingCount = 0, pendingReason = null,
  stalled = false, offline = false, stale = false, failed = false, canceled = false,
  rawStatus = null, continuation = null,
} = {}) {
  let out = base(LIFECYCLE_STATE.BLOCKED, BLOCKED_REASON.NEEDS_INPUT, { rawStatus })
  const replay = normalizeReplayEvents(events)
  let unknownEvent = false
  // A turn that ended on a recoverable error (Hermes/Antigravity "turn failed",
  // a rejected dispatch) emits no `result`. Track the trailing error so an idle
  // lane does not stay Working forever (2026-12-17: two failed Hermes workers
  // showed "2 agents working" for hours with no process alive).
  let trailingRecoverableError = false
  for (const event of replay.events) {
    const contract = classifyCodeEvent(event, { strict: false })
    if (!contract.known) { unknownEvent = true; continue }
    if (contract.eventClass === 'volatile-presence') continue
    if (event.kind === 'pool' && (event.transient || event.pending)) {
      continue
    }
    if (event.kind === 'you' || event.kind === 'assistant' || event.kind === 'tool_result' || event.kind === 'pool') {
      out = base(LIFECYCLE_STATE.WORKING, null, { rawStatus, phase: event.kind })
      trailingRecoverableError = false
    } else if (event.kind === 'propose' || event.kind === 'answer') {
      out = base(LIFECYCLE_STATE.BLOCKED, BLOCKED_REASON.NEEDS_DECISION, { rawStatus })
      trailingRecoverableError = false
    } else if (event.kind === 'needs-input') {
      out = base(LIFECYCLE_STATE.BLOCKED, BLOCKED_REASON.NEEDS_INPUT, { rawStatus })
      trailingRecoverableError = false
    } else if (event.kind === 'error' && event.recoverable !== true) {
      out = base(LIFECYCLE_STATE.FAILED, null, { rawStatus })
      trailingRecoverableError = false
      continue
    } else if (event.kind === 'error') {
      trailingRecoverableError = true
      continue
    } else if (event.kind === 'result') {
      trailingRecoverableError = false
      if (RESULT_CANCELED.has(event.subtype)) out = base(LIFECYCLE_STATE.CANCELED, null, { rawStatus })
      else if (event.subtype && event.subtype !== 'success') out = base(LIFECYCLE_STATE.FAILED, null, { rawStatus })
      // A successful result is authoritative for the execution boundary: the
      // runtime turn finished and the lane is idle. It is not proof that the
      // worker's findings or changed product behavior were independently
      // verified. Keep that evidence dimension in `verified`; pair-control
      // receipts, not transcript claims, are the only authority for upgrading it.
      else out = base(LIFECYCLE_STATE.DONE, null, { rawStatus })
    }
  }

  if (replay.conflicts.length || unknownEvent) out = base(LIFECYCLE_STATE.BLOCKED, BLOCKED_REASON.UNKNOWN_GAP, { rawStatus })
  else if (failed) out = base(LIFECYCLE_STATE.FAILED, null, { rawStatus })
  else if (canceled) out = base(LIFECYCLE_STATE.CANCELED, null, { rawStatus })
  else if (pendingCount > 0) out = base(LIFECYCLE_STATE.BLOCKED, pendingReason || BLOCKED_REASON.NEEDS_DECISION, { rawStatus })
  // This is explanation only. A continuation cannot certify verification or
  // resurrect an interrupted/canceled execution boundary.
  else if (isSafeContinuationProjection(continuation) && !TERMINAL.has(out.state) && continuation.state !== 'terminal') {
    out = base(LIFECYCLE_STATE.BLOCKED, continuation.state === 'waiting_for_human' ? BLOCKED_REASON.NEEDS_INPUT : BLOCKED_REASON.NEEDS_DECISION, { rawStatus, phase: 'continuation' })
  }
  else if (stalled) out = base(LIFECYCLE_STATE.BLOCKED, BLOCKED_REASON.STALLED, { rawStatus, phase: 'stalled' })
  else if (!busy && trailingRecoverableError && out.state === LIFECYCLE_STATE.WORKING) out = base(LIFECYCLE_STATE.FAILED, null, { rawStatus })
  else if (busy && !TERMINAL.has(out.state)) out = base(LIFECYCLE_STATE.WORKING, null, { rawStatus, phase: out.phase || 'active' })
  else if (offline && !TERMINAL.has(out.state)) out = base(LIFECYCLE_STATE.BLOCKED, BLOCKED_REASON.OFFLINE, { rawStatus })

  if (offline) out.transport = 'offline'
  if (stale) out.freshness = 'stale'
  return Object.freeze(out)
}

export function projectFlowLifecycle (rawStatus) {
  switch (rawStatus) {
    case 'building': case 'dispatched': case 'reviewing': case 'assembling': case 'planning':
      return base(LIFECYCLE_STATE.WORKING, null, { rawStatus, phase: rawStatus })
    case 'awaiting_approval': case 'approved':
      return base(LIFECYCLE_STATE.BLOCKED, BLOCKED_REASON.NEEDS_DECISION, { rawStatus })
    case 'pending': case 'ready': case 'reverted':
      return base(LIFECYCLE_STATE.BLOCKED, BLOCKED_REASON.DEPENDENCY, { rawStatus })
    case 'failed': return base(LIFECYCLE_STATE.FAILED, null, { rawStatus })
    case 'cancelled': case 'canceled': return base(LIFECYCLE_STATE.CANCELED, null, { rawStatus })
    // `done` is the Flow execution boundary. Commits and artifacts remain
    // unverified evidence until an authority-bound receipt observes them.
    case 'done': return base(LIFECYCLE_STATE.DONE, null, { rawStatus })
    default: return base(LIFECYCLE_STATE.BLOCKED, BLOCKED_REASON.NEEDS_INPUT, { rawStatus })
  }
}

export function projectRecoveryWatermark ({ events = [], epoch = 0, floor = null, gap = null, offline = false, stale = false } = {}) {
  const replay = normalizeReplayEvents(events)
  const foreignEpoch = replay.events.some((e) => Number.isFinite(e?.epoch) && e.epoch !== epoch)
  const seqEvents = replay.events.filter((e) => Number.isFinite(e?.seq) && (!Number.isFinite(e?.epoch) || e.epoch === epoch))
  const last = seqEvents.reduce((best, e) => !best || e.seq > best.seq ? e : best, null)
  let unknownGap = gap && Number.isFinite(gap.from) && Number.isFinite(gap.to)
    ? { from: gap.from, to: gap.to, reason: gap.reason || 'unknown', recoverable: gap.recoverable !== false }
    : null
  if (!unknownGap && (replay.conflicts.length || foreignEpoch)) {
    const seqs = replay.conflicts.map((c) => c.seq).filter(Number.isFinite)
    unknownGap = {
      from: seqs.length ? Math.min(...seqs) : null,
      to: seqs.length ? Math.max(...seqs) : null,
      reason: replay.conflicts.length ? 'conflicting_event_identity' : 'foreign_epoch',
      recoverable: true,
    }
  }
  if (!unknownGap && seqEvents.length > 1) {
    for (let i = 1; i < seqEvents.length; i++) {
      if (seqEvents[i].seq > seqEvents[i - 1].seq + 1) {
        unknownGap = { from: seqEvents[i - 1].seq + 1, to: seqEvents[i].seq - 1, reason: 'out_of_order_or_trimmed', recoverable: true }
        break
      }
    }
  }
  return Object.freeze({
    epoch,
    floor: Number.isFinite(floor) ? floor : null,
    lastProven: last ? { cid: last.cid || null, seq: last.seq, epoch } : null,
    unknownGap,
    freshness: stale ? 'stale' : 'current',
    transport: offline ? 'offline' : 'online',
    globalRollbackAvailable: false,
  })
}
