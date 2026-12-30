import { claimTurnReceipt } from './turn-receipt.mjs'

const LIMIT = 128
const MAX_BYTES = 4 * 1024 * 1024
const MAX_COMMAND_BYTES = 1024 * 1024
const states = new Set(['received', 'prepared', 'dispatching', 'dispatched', 'completed', 'recovery_required'])
const size = value => Buffer.byteLength(JSON.stringify(value))
const full = () => new Error('Command journal capacity is full; pending commands must be resolved first.')

export function restoreCommandJournal(records) {
  const valid = (Array.isArray(records) ? records : []).filter(r => r && typeof r.cid === 'string' && states.has(r.state))
  // Never silently truncate acknowledged, unresolved work during restore.
  if (valid.length > LIMIT || valid.reduce((n, r) => n + size(r.payload), 0) > MAX_BYTES) throw full()
  return valid
}
export function recordCommand(entry, payload) {
  const cid = typeof payload?.cid === 'string' ? payload.cid : ''
  if (!cid) return null
  const journal = entry.commandJournal || (entry.commandJournal = [])
  const existing = journal.find(r => r.cid === cid)
  if (existing) return existing
  const encoded = JSON.stringify(payload)
  const bytes = Buffer.byteLength(encoded)
  if (bytes > MAX_COMMAND_BYTES) throw new Error('Command is too large to persist safely.')
  let total = journal.reduce((n, r) => n + size(r.payload), 0)
  while (journal.length >= LIMIT || total + bytes > MAX_BYTES) {
    const i = journal.findIndex(r => r.state === 'completed')
    if (i < 0) throw full()
    total -= size(journal[i].payload)
    journal.splice(i, 1)
  }
  const record = { cid, state: 'received', payload: JSON.parse(encoded), createdAt: Date.now(), updatedAt: Date.now() }
  journal.push(record)
  return record
}
export function transitionCommand(entry, cid, state) {
  if (!states.has(state)) throw new TypeError(`invalid command journal state: ${state}`)
  const record = entry?.commandJournal?.find(r => r.cid === cid)
  if (!record) return null
  // A synchronous native result may arrive before sendTurn returns.
  if (record.state === 'completed' && state === 'dispatched') return record
  record.state = state; record.updatedAt = Date.now()
  return record
}
export function acceptDurableCommand(entry, payload) {
  if (entry.receivedTurnCids?.has(payload.cid)) return { duplicate: true, claimed: false }
  const oldJournal = [...(entry.commandJournal || [])]
  const oldReceipts = new Set(entry.receivedTurnCids || [])
  try {
    recordCommand(entry, payload)
    const receipt = claimTurnReceipt(entry, payload.cid)
    if (entry.flush?.() !== true) throw new Error('Command persistence failed; no receipt was issued.')
    return receipt
  } catch (error) {
    entry.commandJournal = oldJournal
    entry.receivedTurnCids = oldReceipts
    throw error
  }
}
export function beginCommandDispatch(entry, cid) {
  if (!cid) return
  const record = entry.commandJournal?.find(r => r.cid === cid)
  if (!record) throw new Error('Command has no durable receipt.')
  const previous = record.state
  transitionCommand(entry, cid, 'dispatching')
  if (entry.flush?.() !== true) {
    record.state = previous
    throw new Error('Command dispatch persistence failed; agent was not called.')
  }
  const pending = entry._dispatchingCommandCids || (entry._dispatchingCommandCids = [])
  if (!pending.includes(cid)) pending.push(cid)
}
// Reserve the oldest dispatch for this result before an async image tail delays
// persistence. A newer queued command must never consume an older result.
export function takeCommandResult(entry) { return entry._dispatchingCommandCids?.shift() || null }
export function completeCommand(entry, cid) {
  if (!cid) return false
  const record = entry.commandJournal?.find(r => r.cid === cid)
  if (!record) return false
  const previous = record.state
  transitionCommand(entry, cid, 'completed')
  if (entry.flush?.() !== true) { record.state = previous; return false }
  if (entry._dispatchingCommandCids) entry._dispatchingCommandCids = entry._dispatchingCommandCids.filter(id => id !== cid)
  return true
}
// An unresolved record whose restart notice the person already saw is settled by
// the first LATER command that completed: they read "resend only if it did not
// run" and moved on. Without this, one uncertain turn stayed `recovery_required`
// forever, and every later restore of the lane treated it as live journal
// recovery: the idle recap carry was nulled and the missing-resume self-heal was
// disabled. A lane past the native-resume window then woke with no context at all
// (Max 2026-12-14, 3ae6303c: a 2026-12-07 record blanked a Lies of P thread).
// Legacy notified records have no notifiedAt; their updatedAt is the last restart
// that re-marked them, which is never earlier than the notice.
function supersededRecovery(record, journal) {
  if (record.state === 'completed' || record.recoveryNotified !== true) return false
  const noticeAt = Number(record.notifiedAt ?? record.updatedAt ?? record.createdAt) || 0
  return journal.some(r => r !== record && r.state === 'completed' && Number(r.createdAt) > noticeAt)
}

// Bridges up to 0.7.516 matched one message per Claude result, so messages steered into a
// running turn were saved as unfinished although the agent had answered them. Settle those
// from the lane's own log at restore: output and then a turn end followed the message, and
// nothing has run since. A message with no output after it keeps its warning. Claude only:
// other runtimes can hold a queued message across another turn's result.
const OUTPUT = new Set(['assistant', 'tool_result'])
const UNSETTLED = new Set(['dispatching', 'dispatched', 'recovery_required'])
const settle = (record, resolution) => { record.state = 'completed'; record.resolution = resolution; record.updatedAt = Date.now() }
const ownText = (payload) => String(payload?.body ?? payload?.text ?? '').replace(/^\s*\[From:[^\]]*\]\s*/, '').trim()
export function settleAnsweredCommands(records, log, runtime = 'claude') {
  if (runtime !== 'claude' || !Array.isArray(records) || !Array.isArray(log)) return 0
  // Bridges up to 0.7.519 never marked /compact and /clear as done. Both are refused while
  // a turn runs, so the first turn end after one is its own, whatever happened later.
  let slashes = 0
  for (const record of records) {
    if (!UNSETTLED.has(record?.state) || !/^\/(?:compact|clear)\b/.test(ownText(record.payload))) continue
    if (!log.some(e => e?.kind === 'result' && !e.recovered && Number(e.ts) >= Number(record.createdAt))) continue
    settle(record, 'answered'); slashes++
  }
  return slashes + settleAnsweredTurns(records, log)
}
function settleAnsweredTurns(records, log) {
  const end = log.findLastIndex(e => e?.kind === 'result')
  if (end < 0 || log.slice(end + 1).some(e => e?.kind === 'you' || OUTPUT.has(e?.kind))) return 0
  let settled = 0
  for (const record of records) {
    if (!UNSETTLED.has(record?.state)) continue
    let from = log.findIndex(e => e?.kind === 'you' && e.cid === record.cid)
    if (from < 0) from = log.findIndex(e => Number(e?.ts) >= Number(record.createdAt))
    if (from < 0 || from > end) continue
    if (log[end].subtype !== 'aborted' && !log.slice(from, end).some(e => OUTPUT.has(e?.kind))) continue
    settle(record, 'answered')
    settled++
  }
  return settled
}

// The restart cut a turn off, but the agent had already answered part of it: the message
// arrived, and the lane can continue by itself instead of asking the person to resend.
// The message that started the turn is proven by any answer after it. A message steered
// into a running turn is not: the output that follows can belong to the model call already
// in flight. It counts once a later model call answered (Claude only, others may queue it).
const mainLane = e => e && (e.parentToolUseId == null)
function startsTurn(log, index) {
  for (let i = index - 1; i >= 0; i--) {
    if (['result', 'error', 'propose', 'pool'].includes(log[i]?.kind)) return true
    if (log[i]?.kind === 'you' || (OUTPUT.has(log[i]?.kind) && mainLane(log[i]))) return false
  }
  return true
}
function laterCallAnswered(events) {
  let toolDone = false, toolCalls = 0
  for (const e of events) {
    if (e?.kind === 'result') { toolDone = true; toolCalls = 1; continue }
    if (!OUTPUT.has(e?.kind) || !mainLane(e)) continue
    if (e.kind === 'tool_result') { toolDone = true; continue }
    if (!toolDone) continue
    // Parallel tool calls of ONE model call can land after an early tool result. Text is
    // always a new call; a tool call only counts the second time around.
    if (!(e.blocks || []).every(b => b?.type === 'tool_use') || ++toolCalls > 1) return true
    toolDone = false
  }
  return false
}
export function settleDeliveredCommands(records, log, runtime = 'claude') {
  if (!Array.isArray(records) || !Array.isArray(log)) return 0
  const open = records.filter(r => UNSETTLED.has(r?.state) && r.recoveryNotified !== true)
    .sort((a, b) => Number(a.createdAt) - Number(b.createdAt))
  let settled = 0
  open.forEach((record, i) => {
    const at = log.findIndex(e => e?.kind === 'you' && !e.recovered && e.cid === record.cid)
    // A long turn can push its own message out of the bounded log.
    if (at < 0 && !(Number(log[0]?.ts) > Number(record.createdAt))) return
    const after = log.slice(at + 1)
    const starter = i === 0 && at >= 0 && startsTurn(log, at)
    const arrived = starter
      ? after.some(e => e?.kind === 'assistant' && mainLane(e))
      : runtime === 'claude' && laterCallAnswered(after)
    if (!arrived) return
    settle(record, 'interrupted'); settled++
  })
  return settled
}

/** What a person reads after a restart, naming the message it is about. */
export function recoveryNotice(command) {
  const line = ownText(command?.payload).split('\n').find(l => l.trim())?.trim() || ''
  const what = line ? `“${line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line}”` : 'your last message'
  return command?.recovery === 'safe_redelivery'
    ? `The bridge restarted before the agent got ${what}. Send it again.`
    : `The bridge restarted just as the agent was getting ${what}. Check whether it did this before you send it again.`
}

/** True when a restored journal still holds a command that needs explicit recovery. */
export function hasPendingCommandRecovery(records) {
  const journal = Array.isArray(records) ? records : []
  return journal.some(r => r && r.state !== 'completed' && !supersededRecovery(r, journal))
}

export function recoverableCommands(entry) {
  const out = []
  const journal = entry?.commandJournal || []
  for (const record of journal) {
    if (supersededRecovery(record, journal)) {
      record.state = 'completed'; record.resolution = 'superseded'; record.updatedAt = Date.now()
      continue
    }
    if (record.state === 'received' || record.state === 'prepared') out.push({ ...record, recovery: 'safe_redelivery' })
    else if (record.state !== 'completed') {
      record.state = 'recovery_required'; record.updatedAt = Date.now()
      out.push({ ...record, recovery: 'dispatch_uncertain' })
    }
  }
  return out
}

// Existing notices are evidence too, including snapshots from before this flag
// existed. Persist the marker with the notice so log trimming and another restart
// cannot append another warning for the same unresolved request.
export function unnotifiedRecoveryCommands(entry, commands) {
  return commands.filter(command => {
    const record = entry.commandJournal.find(r => r.cid === command.cid)
    const alreadyNotified = record.recoveryNotified === true
      || entry.log?.some(event => event.kind === 'error' && event.recoverable === true && event.commandCid === command.cid)
    if (record.recoveryNotified !== true) record.notifiedAt = Date.now()
    record.recoveryNotified = true
    return !alreadyNotified
  })
}

// --- Steer latency sampling (P0 instrumentation) ----------------------------
// A bounded, NON-persistent, in-memory ring of steer samples, one per steered
// turn. Measurement only: it never changes a turn's control flow, the emitted
// event stream, or the command journal (which stays authoritative for per-cid
// accept/prep). The ring lives on the lane entry in bridge.mjs and dies with it;
// it is deliberately never persisted or broadcast. Surfaced by /steer-latency.
export const STEER_LATENCY_MAX = 64

/** Append a sample to the ring, returning a NEW array bounded to STEER_LATENCY_MAX (newest kept). */
export function recordSteerSample(ring, sample) {
  const next = (Array.isArray(ring) ? ring : []).concat([sample])
  return next.length > STEER_LATENCY_MAX ? next.slice(-STEER_LATENCY_MAX) : next
}

const nearestRank = (sorted, p) => {
  if (!sorted.length) return null
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

const round1 = (v) => (v == null ? null : Math.round(v * 10) / 10)
// Bridge-local hops must never be negative (that would be nonsense ordering), so
// they drop those. The cross-clock send->recv hop keeps them: a negative there is
// a real "client clock ahead" result, and dropping it would bias p50/p95 upward.
const hopStats = (samples, pick, { allowNegative = false } = {}) => {
  const vals = samples.map(pick).filter((v) => Number.isFinite(v) && (allowNegative || v >= 0)).sort((a, b) => a - b)
  if (!vals.length) return null
  return { n: vals.length, neg: vals.filter((v) => v < 0).length, p50: round1(nearestRank(vals, 50)), p95: round1(nearestRank(vals, 95)), max: round1(vals[vals.length - 1]) }
}

// Per-hop count, p50, p95, max. send->recv crosses clocks (client t_send ->
// bridge t_recv) and is labelled as including clock skew + network; it is never
// subtracted from, or mixed into, the bridge-local hops.
// `pending` is how many steered samples are still waiting for their first
// post-push event. They are real samples already in the ring, so they are
// reported separately rather than silently missing from push->fold n.
export function steerLatencyReport(ring, { pending = 0 } = {}) {
  const samples = (Array.isArray(ring) ? ring : []).filter((s) => s && typeof s === 'object')
  const pendingN = Number.isFinite(Number(pending)) && Number(pending) > 0 ? Math.floor(Number(pending)) : 0
  const pendingNote = pendingN
    ? `  note: ${pendingN} steered sample${pendingN === 1 ? '' : 's'} still awaiting a first post-push event; a sample whose turn ends or whose lane resets before one arrives never gets a t_fold.`
    : null
  if (!samples.length) {
    return ['Steer latency: no steer samples recorded in this lane yet (Claude instrumentation only).', ...(pendingNote ? [pendingNote] : [])].join('\n')
  }
  const hops = [
    ['send->recv', (s) => (Number.isFinite(s.tSendClient) && Number.isFinite(s.tRecv)) ? s.tRecv - s.tSendClient : null, true],
    ['recv->prep', (s) => (Number.isFinite(s.tRecv) && Number.isFinite(s.tPrepDone)) ? s.tPrepDone - s.tRecv : null, false],
    ['prep->push', (s) => (Number.isFinite(s.tPrepDone) && Number.isFinite(s.tPush)) ? s.tPush - s.tPrepDone : null, false],
    ['push->fold', (s) => (Number.isFinite(s.tPush) && Number.isFinite(s.tFold)) ? s.tFold - s.tPush : null, false],
  ]
  const lines = hops.map(([label, pick, signed]) => {
    const st = hopStats(samples, pick, { allowNegative: signed })
    if (!st) return `  ${label.padEnd(11)} n=  0  (no samples)`
    const neg = signed && st.neg ? `  neg=${st.neg}` : ''
    return `  ${label.padEnd(11)} n=${String(st.n).padStart(3)}  p50=${String(st.p50).padStart(5)}ms  p95=${String(st.p95).padStart(5)}ms  max=${String(st.max).padStart(5)}ms${neg}`
  })
  const kinds = {}
  for (const s of samples) if (s.tFoldKind) kinds[s.tFoldKind] = (kinds[s.tFoldKind] || 0) + 1
  const kindNote = Object.keys(kinds).length
    ? `  note: push->fold is the first event after the push in the steer's turn rev, NOT necessarily a new model call; fold event kinds: ${Object.entries(kinds).map(([k, n]) => `${k} ${n}`).join(', ')}. Stream/thinking/active-status/tool-result kinds are output from the call already in flight and are not a model fold; only a fold into a NEW model turn counts. A result/error fold means the steer never folded.`
    : null
  return [
    `Steer latency - ${samples.length} steer sample${samples.length === 1 ? '' : 's'}, one per accepted steer (a turn can hold more than one) (ring cap ${STEER_LATENCY_MAX}, newest kept; bridge-local unless noted)`,
    ...lines,
    ...(kindNote ? [kindNote] : []),
    ...(pendingNote ? [pendingNote] : []),
    '  note: send->recv crosses clocks (client t_send -> bridge t_recv); it includes clock skew + network, is NOT pure bridge latency, and is never subtracted from the bridge-local hops. Negative send->recv deltas are kept (client clock ahead) and counted as neg; bridge-local hops drop negatives.',
  ].join('\n')
}
