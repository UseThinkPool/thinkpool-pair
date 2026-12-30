import { appendCurrentPersonRequest, buildRecapFromLog } from './recap.mjs'

export const SIDE_RECAP_CAP = 12_000
export const SIDE_CONTEXT_CAP = 4
export const SIDE_CONTEXT_SUMMARY_CAP = 3200

export const SIDE_HANDOFF_BROUGHT_LINE = 'Brought to main.'
export const SIDE_HANDOFF_BUSY_LINE = 'Queued for main. It starts when main finishes its current turn.'
export const SIDE_HANDOFF_FAILED_MESSAGE = 'Couldn’t prepare a handoff. Try again.'
export const SIDE_HANDOFF_PARENT_GONE_MESSAGE = 'The main terminal is no longer available.'
export const SIDE_HANDOFF_INTERRUPTED_MESSAGE = 'A restart interrupted the handoff. Press Bring to main again.'
export const SIDE_HANDOFF_INTERRUPTED_RESET_MESSAGE = 'Handoff interrupted. Press Bring to main again.'
export const SIDE_HANDOFF_QUEUE_FULL_MESSAGE = 'Couldn’t bring it to main. Main already has 4 handoffs waiting. Try again after it catches up.'
export const SIDE_HANDOFF_ADMISSION_BUSY_MESSAGE = 'A new turn started on the side lane. Press Bring to main again.'
export const SIDE_CONTEXT_KEPT_MESSAGE = 'The side lane’s handoff is waiting. It goes in with your next message.'

export const SIDE_ROLE_PROMPT = `You are a thinkpool side lane attached to a main terminal.
Focus first on reading, searching, comparing, and answering the side task. You are a full agent and share the main terminal's working directory, so coordinate through thinkpool Peer before changing files that another lane may be editing. Do not make edits unless a person explicitly asks for them in this side lane. Keep the investigation self-contained; the main terminal receives nothing until a person chooses Bring to main.`

export const SIDE_HANDOFF_PROMPT = `Prepare a compact handoff for the main terminal now.
Return only the handoff in Markdown, using these sections in this order:
## Conclusion
One or two sentences that answer the task.
## Evidence
A numbered list of the strongest evidence.
## Changed
Files changed or artifacts produced. Include this section only if something changed.
## Open
Unresolved questions or risks. Include this section only if something is unresolved.
## Next
The recommended next action.
Aim for 200 words or fewer. Do not continue the investigation and do not address the reader conversationally.`

// Pasted text staged beside `/side`. The web sends it as { text, lines, chars }
// so both readers show a collapsed pill; the agent reads the full text fenced.
export function normalizeSidePastes(value, max = 5) {
  return (Array.isArray(value) ? value : [])
    .filter((paste) => typeof paste?.text === 'string' && paste.text)
    .slice(0, max)
    .map(({ text }) => ({ text, lines: text.split('\n').length, chars: text.length }))
}

// Fence longer than any backtick run inside, so pasted Markdown cannot break out.
const fencePaste = (text) => {
  let longest = 0
  for (const run of text.matchAll(/`+/g)) longest = Math.max(longest, run[0].length)
  const mark = '`'.repeat(Math.max(3, longest + 1))
  return `${mark}\n${text}\n${mark}`
}

export function sideTaskPrompt({ task, pastes = [], filePaths = [] } = {}) {
  return [
    String(task || '').trim(),
    ...normalizeSidePastes(pastes).map((paste) => fencePaste(paste.text)),
    filePaths.map((filePath) => `"${filePath}"`).join(' '),
  ].filter(Boolean).join('\n\n')
}

export const SIDE_MAIN_TURN_PROMPT = `A room member chose Bring to main.
Read the side-lane handoff below, incorporate the relevant findings into the main lane's current work, and respond now. If the handoff recommends a next step that is already authorized and in scope, take it; otherwise explain the concrete impact on the current work.`

export function sideSnapshot(log) {
  return buildRecapFromLog(Array.isArray(log) ? log : [], SIDE_RECAP_CAP, { reason: 'side', includeCheckpoint: false })
}

// ── Handoff turn capture ────────────────────────────────────────────────────
// Capture the handoff turn's final top-level answer from the event stream as it
// arrives. It must not depend on entry.log: the result handler runs before the
// image-ordered emitTail queues, so the final assistant text may still be
// waiting behind a screenshot upload when the result event lands.
//
// `text` is the segment after the last top-level tool boundary; narration
// before tool calls is replaced by a later segment. `fallback` keeps the last
// non-empty completed segment so a trailing tool call (for example a todo
// update after the answer) does not erase an otherwise complete handoff.
// Subagent text (events carrying parentToolUseId) is ignored entirely.
export function startHandoffCapture() {
  return { text: '', fallback: '' }
}

function joinCapturedProse(left, right) {
  const a = String(left || '')
  const b = String(right || '')
  if (!a) return b
  if (!b) return a
  if (/\n\s*$/.test(a) || /^\s*\n/.test(b)) return a + b
  return `${a.replace(/[ \t]+$/, '')}\n\n${b}`
}

function closeCapturedSegment(text, fallback) {
  return { text: '', fallback: String(text || '').trim() ? text : fallback }
}

export function handoffCaptureEvent(state, evt) {
  const text = String(state?.text || '')
  const fallback = String(state?.fallback || '')
  if (!evt || typeof evt !== 'object') return { text, fallback }
  if (evt.kind !== 'assistant' && evt.kind !== 'tool_result') return { text, fallback }
  // Subagent (Task) output belongs to the child tool, never the final answer.
  if (evt.parentToolUseId) return { text, fallback }
  if (evt.kind === 'tool_result') return closeCapturedSegment(text, fallback)
  let nextText = text
  let nextFallback = fallback
  for (const block of Array.isArray(evt.blocks) ? evt.blocks : []) {
    if (block?.type === 'text') {
      const piece = String(block.text ?? '')
      if (piece.trim()) nextText = joinCapturedProse(nextText, piece)
    } else if (block?.type === 'tool_use') {
      // Anything said before a top-level tool call is a completed segment;
      // later prose (if any) wins, otherwise this segment is the fallback.
      if (nextText.trim()) nextFallback = nextText
      nextText = ''
    }
  }
  return { text: nextText, fallback: nextFallback }
}

export function handoffCapturedText(state) {
  if (typeof state === 'string') return state.trim()
  const current = String(state?.text || '').trim()
  if (current) return current
  return String(state?.fallback || '').trim()
}

function captureTextFromEvents(events, afterSeq = 0) {
  let state = startHandoffCapture()
  for (const event of Array.isArray(events) ? events : []) {
    if (Number.isFinite(afterSeq) && Number.isFinite(event?.seq) && event.seq <= afterSeq) continue
    state = handoffCaptureEvent(state, event)
  }
  return handoffCapturedText(state)
}

// Choose the handoff summary. The captured stream is authoritative; the log is
// a fallback for legacy/restored data. Claude's resultText is deliberately
// clipped for the turn-done banner, so it is never used as handoff prose.
export function selectHandoffSummary({ captured, runtime = 'claude', resultText = null, log = [], afterSeq = 0 } = {}) {
  const fromCapture = handoffCapturedText(captured)
  if (fromCapture) return fromCapture
  const fromLog = captureTextFromEvents(log, afterSeq)
  if (fromLog) return fromLog
  if (runtime === 'claude') return ''
  return String(resultText || '').trim()
}

// Classify a result/error event for a pending request. Every result event is
// terminal for its own turn (a Hermes queued message is a later turn with a new
// revision). An error is non-terminal only while the runtime's turn is still
// active: Claude stall recovery emits while turnActive is true, while terminal
// provider failures clear turnActive before emitting.
export function handoffTurnOutcome(evt, { turnActive = false } = {}) {
  if (!evt || typeof evt !== 'object') return 'continue'
  if (evt.kind !== 'result' && evt.kind !== 'error') return 'continue'
  if (evt.kind === 'error') return evt.recoverable === true && turnActive === true ? 'continue' : 'failed'
  const subtype = String(evt.subtype || '').toLowerCase()
  return !subtype || subtype === 'success' || subtype === 'end_turn' ? 'success' : 'failed'
}

export function resolveSideHandback({ request, evt, turnActive = false, runtime = 'claude', log = [], resultText = null } = {}) {
  if (!request) return { status: 'ignore' }
  if (!evt || (evt.kind !== 'result' && evt.kind !== 'error')) return { status: 'continue' }
  const requestRev = Number(request.turnRev)
  const eventRev = Number(evt.turnRev)
  if (Number.isFinite(requestRev) && requestRev > 0 && Number.isFinite(eventRev) && eventRev > 0) {
    // Earlier revision: belongs to a turn before the request. Later revision:
    // the request's own turn is gone (a steer or another turn superseded it).
    if (eventRev < requestRev) return { status: 'ignore' }
    if (eventRev > requestRev) return { status: 'fail', reason: 'revision-superseded' }
  }
  const outcome = handoffTurnOutcome(evt, { turnActive })
  if (outcome === 'continue') return { status: 'continue' }
  if (outcome === 'failed') return { status: 'fail', reason: 'turn-failed' }
  const summary = selectHandoffSummary({
    captured: request.capture,
    runtime,
    resultText: resultText ?? evt?.resultText,
    log,
    afterSeq: request.afterSeq,
  })
  if (!summary) return { status: 'fail', reason: 'empty' }
  return { status: 'deliver', summary }
}

// ── Main-lane context block ─────────────────────────────────────────────────
export function sideContextBlock({ sideId, sideName, task, summary, maxChars = SIDE_CONTEXT_SUMMARY_CAP }) {
  const label = String(sideName || 'Side lane').trim()
  const ref = String(sideId || '').slice(0, 8)
  const full = String(summary || '').trim()
  const cap = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Number(maxChars) : SIDE_CONTEXT_SUMMARY_CAP
  let body = full
  let shortened = false
  if (full.length > cap) {
    shortened = true
    const suffix = `\n\n[shortened, full text in side lane ${ref || 'side lane'}]`
    const cut = Math.max(0, cap - suffix.length)
    body = `${full.slice(0, cut).trimEnd()}${suffix}`
  }
  const lines = [
    `--- side-lane handoff: ${label}${ref ? ` (${ref})` : ''} ---`,
    task ? `Task: ${String(task).trim()}` : '',
    body,
    shortened ? '' : 'The handoff above is complete. Use read_terminal on this side lane only if you need missing detail.',
    '--- end side-lane handoff ---',
  ]
  return lines.filter(Boolean).join('\n')
}

// ── Queue for main ──────────────────────────────────────────────────────────
// Never drop an older queued handoff to make room for a new one: the caller
// refuses the new handoff visibly instead (the queue length is unchanged).
export function appendSideContext(contexts, context, cap = SIDE_CONTEXT_CAP) {
  const list = Array.isArray(contexts) ? contexts.filter(Boolean) : []
  if (!context) return list
  if (list.length >= cap) return list
  return [...list, context]
}

// Put in-flight contexts back in the queue (deduped, newest kept on overflow).
export function restoreSideContexts(pending, inFlight, cap = SIDE_CONTEXT_CAP) {
  const merged = Array.isArray(pending) ? pending.filter(Boolean) : []
  for (const item of Array.isArray(inFlight) ? inFlight : []) {
    if (item && !merged.includes(item)) merged.push(item)
  }
  return merged.slice(-cap)
}

// Drop the acknowledged in-flight contexts from the queue at the terminal boundary.
export function acknowledgeSideContexts(pending, inFlight) {
  const remaining = Array.isArray(pending) ? pending.filter(Boolean) : []
  for (const item of Array.isArray(inFlight) ? inFlight : []) {
    if (!item) continue
    const index = remaining.indexOf(item)
    if (index >= 0) remaining.splice(index, 1)
  }
  return remaining
}

// A person's turn in main carries queued handoffs into that turn. Never carry
// one that is already in flight on its own turn: doing so sends it twice.
export function takeCarriedSideContexts(pending, inFlight) {
  const queued = Array.isArray(pending) ? pending.filter(Boolean) : []
  const inFlightSet = new Set((Array.isArray(inFlight) ? inFlight : []).filter(Boolean).map(String))
  const carried = []
  const remaining = []
  for (const context of queued) {
    if (inFlightSet.has(String(context))) remaining.push(context)
    else carried.push(context)
  }
  return { carried, remaining }
}

// Snapshot the context a person's turn is about to carry (recap, checkpoint,
// queued handoffs) so a refused or failed preparation can put it back in order.
export function captureCarriedTurnContext(entry) {
  return {
    recap: typeof entry?.pendingRecap === 'string' ? entry.pendingRecap : null,
    checkpoint: typeof entry?.pendingCheckpoint === 'string' ? entry.pendingCheckpoint : null,
    sideContexts: Array.isArray(entry?.pendingSideContexts) ? [...entry.pendingSideContexts] : [],
    sideContextsInFlight: Array.isArray(entry?.sideContextsInFlight) ? [...entry.sideContextsInFlight] : [],
    hold: entry?.sideContextsHold === true,
  }
}

function carriedFromSnapshot(snapshot) {
  const inFlightBefore = new Set((Array.isArray(snapshot?.sideContextsInFlight) ? snapshot.sideContextsInFlight : []).filter(Boolean).map(String))
  return (Array.isArray(snapshot?.sideContexts) ? snapshot.sideContexts : []).filter((context) => context && !inFlightBefore.has(String(context)))
}

// Merge only the handoffs THIS turn actually carried with whatever is queued
// now, preserving the original order for items present in both.
function mergeCarriedSideContexts(entry, snapshot, carried) {
  const carriedSet = new Set(carried.map(String))
  const current = Array.isArray(entry.pendingSideContexts) ? entry.pendingSideContexts.filter(Boolean) : []
  const merged = []
  for (const context of Array.isArray(snapshot.sideContexts) ? snapshot.sideContexts : []) {
    if (!context) continue
    if ((carriedSet.has(String(context)) || current.includes(context)) && !merged.includes(context)) merged.push(context)
  }
  for (const context of current) if (!merged.includes(context)) merged.push(context)
  entry.pendingSideContexts = merged.slice(-SIDE_CONTEXT_CAP)
}

export function restoreCarriedTurnContext(entry, snapshot = entry?._carriedTurnContext) {
  if (!entry || !snapshot) return false
  if (snapshot.recap && !entry.pendingRecap) entry.pendingRecap = snapshot.recap
  if (snapshot.checkpoint && !entry.pendingCheckpoint) entry.pendingCheckpoint = snapshot.checkpoint
  mergeCarriedSideContexts(entry, snapshot, carriedFromSnapshot(snapshot))
  entry.sideContextsHold = snapshot.hold === true
  delete entry._carriedTurnContext
  return true
}

// On acceptance, the carried handoffs are delivered by THIS turn: keep them in
// pendingSideContexts and append them to sideContextsInFlight so the terminal
// and restart rules cover them exactly like a dispatched handoff turn.
export function acceptCarriedTurnContext(entry, snapshot = entry?._carriedTurnContext) {
  if (!entry || !snapshot) return false
  const carried = carriedFromSnapshot(snapshot)
  mergeCarriedSideContexts(entry, snapshot, carried)
  const flight = []
  for (const context of [...(Array.isArray(entry.sideContextsInFlight) ? entry.sideContextsInFlight : []), ...carried]) {
    if (context && !flight.includes(context)) flight.push(context)
  }
  entry.sideContextsInFlight = flight.slice(-SIDE_CONTEXT_CAP)
  if (entry.sideContextsInFlight.length) {
    const previous = normalizeSideContextPreface(entry.sideContextsInFlightPreface)
    const recap = snapshot.recap || previous?.recap || null
    const checkpoint = snapshot.checkpoint || previous?.checkpoint || null
    entry.sideContextsInFlightPreface = recap || checkpoint ? { recap, checkpoint } : null
  }
  // Only a newly carried handoff needs fresh output to count as received. A plain
  // message sent while main already works on a handoff must keep the flag, or a
  // later failure would queue (and deliver) that handoff a second time.
  if (carried.length) entry._sideContextTurnOutput = false
  entry.sideContextsHold = false
  delete entry._carriedTurnContext
  return true
}

// The code-turn carry/refuse blocks stay inline in bridge.mjs; expose the
// helpers on takeCarriedSideContexts so those blocks only need the identifier
// they already call (and the extracted-block harness keeps working).
takeCarriedSideContexts.captureTurnContext = captureCarriedTurnContext
takeCarriedSideContexts.restoreTurnContext = restoreCarriedTurnContext
takeCarriedSideContexts.acceptTurnContext = acceptCarriedTurnContext

// Busy for a side-context dispatch: a running turn, startup latch, or an
// in-flight handoff. A waiting permission/approval card does NOT make an idle
// lane busy (a card inside a running turn is already covered by turnActive).
export function sideContextLaneBusy(entry, { laneBusy } = {}) {
  const busy = typeof laneBusy === 'function'
    ? laneBusy(entry)
    : (typeof entry?.busy === 'boolean'
      ? entry.busy
      : (typeof entry?._busyAnn === 'boolean' ? entry._busyAnn : entry?.session?.turnActive === true))
  if (busy === true || entry?.session?.turnActive === true) return true
  if (entry?._initialDispatchPending === true) return true
  if ((entry?.sideContextsInFlight?.length || 0) > 0) return true
  return false
}

// What a terminal result/error means for the in-flight handoff batch. A
// terminal error or failed result with no top-level assistant/tool output
// leaves the handoff queued for main's next turn (a Stop, an abort, or any
// turn that produced output acknowledges it as before).
export function sideContextTerminalAction(evt, { turnActive = false, hadOutput = false, personStopped = false } = {}) {
  if (!evt) return 'none'
  if (evt.kind === 'error') {
    if (evt.recoverable === true && turnActive === true) return 'none'
    return hadOutput ? 'acknowledge' : 'keep-pending'
  }
  if (evt.kind !== 'result') return 'none'
  const subtype = String(evt.subtype || '').toLowerCase()
  const success = !subtype || subtype === 'success' || subtype === 'end_turn'
  if (success) return 'acknowledge'
  // An aborted result is Stop only when a person's abort was admitted for this
  // turn; a startup/stall abort with no output keeps the handoff queued.
  if (subtype === 'aborted') return hadOutput || personStopped ? 'acknowledge' : 'keep-pending'
  return hadOutput ? 'acknowledge' : 'keep-pending'
}

export function applySideContextTerminal(entry, evt, opts = {}) {
  if (!entry || !evt || !entry.sideContextsInFlight?.length) return 'none'
  const action = sideContextTerminalAction(evt, opts)
  if (action === 'none') return 'none'
  if (action === 'acknowledge') {
    entry.pendingSideContexts = acknowledgeSideContexts(entry.pendingSideContexts, entry.sideContextsInFlight)
    entry.sideContextsInFlight = []
    entry.sideContextsInFlightPreface = null
  } else {
    // Keep pendingSideContexts; clear only the in-flight record. Restore a
    // combined turn's recap/checkpoint unless newer ones already exist.
    requeueSideContextPreface(entry)
    entry.sideContextsInFlight = []
    entry.sideContextsInFlightPreface = null
  }
  entry._sideContextTurnOutput = false
  return action
}

// Back-compat boolean view: true only when the pending handoff was acknowledged.
export function sideContextAckOnEvent(entry, evt, { turnActive = false, hadOutput = false, personStopped = false } = {}) {
  return applySideContextTerminal(entry, evt, { turnActive, hadOutput, personStopped }) === 'acknowledge'
}

export function normalizeSideContextPreface(value) {
  if (!value || typeof value !== 'object') return null
  const recap = typeof value.recap === 'string' && value.recap.trim() ? value.recap : null
  const checkpoint = typeof value.checkpoint === 'string' && value.checkpoint.trim() ? value.checkpoint : null
  return recap || checkpoint ? { recap, checkpoint } : null
}

// Open-time reconciliation: a resumed in-flight handoff keeps its preface;
// a requeued one returns its recap/checkpoint unless the restored carry
// already supplied newer ones.
export function resolveRestoredSideContextPreface({ inFlight, pendingRecap = null, pendingCheckpoint = null, preface = null } = {}) {
  const stored = normalizeSideContextPreface(preface)
  const recap = typeof pendingRecap === 'string' ? pendingRecap : ''
  const checkpoint = typeof pendingCheckpoint === 'string' ? pendingCheckpoint : ''
  if (Array.isArray(inFlight) && inFlight.length) return { preface: stored, recap, checkpoint }
  if (!stored) return { preface: null, recap, checkpoint }
  return {
    preface: null,
    recap: recap || stored.recap || '',
    checkpoint: checkpoint || stored.checkpoint || '',
  }
}

// Put a saved in-flight turn's recap/checkpoint back unless newer ones exist.
export function requeueSideContextPreface(entry) {
  const preface = normalizeSideContextPreface(entry?.sideContextsInFlightPreface)
  if (!preface) return false
  if (preface.recap && !entry.pendingRecap) entry.pendingRecap = preface.recap
  if (preface.checkpoint && !entry.pendingCheckpoint) entry.pendingCheckpoint = preface.checkpoint
  return true
}

// Pull the pending recap/checkpoint into the handoff turn so the runtime's
// init event can never send the recap as a second message into that turn.
export function takeSideContextTurnPreface(entry) {
  const recap = typeof entry?.pendingRecap === 'string' && entry.pendingRecap.trim() ? entry.pendingRecap : null
  const checkpoint = typeof entry?.pendingCheckpoint === 'string' && entry.pendingCheckpoint.trim() ? entry.pendingCheckpoint : null
  if (recap) entry.pendingRecap = null
  if (checkpoint) entry.pendingCheckpoint = null
  return { recap, checkpoint }
}

export function restoreSideContextTurnPreface(entry, taken) {
  if (!entry || !taken) return
  if (taken.recap && !entry.pendingRecap) entry.pendingRecap = taken.recap
  if (taken.checkpoint && !entry.pendingCheckpoint) entry.pendingCheckpoint = taken.checkpoint
}

// Merge a rebuilt lane's pending recap/checkpoint into a bridge-authored turn.
// Without this the turn reaches a blank runtime first and the init event sends
// the recap as a second message behind it: Bring to main then reports that no
// work was done. A bare slash command keeps the carry pending because wrapping
// it in prose would stop the runtime from recognising it.
export function takeBridgeTurnCarry(entry, text) {
  if (/^\s*\//.test(String(text || ''))) return { text, taken: null }
  const taken = takeSideContextTurnPreface(entry)
  const carried = [taken.recap, taken.checkpoint].filter(Boolean)
  if (!carried.length) return { text, taken: null }
  return { text: appendCurrentPersonRequest(carried, text), taken }
}

// Dispatch the queued handoffs into main with injected bridge dependencies.
// Persist the in-flight batch before sendTurn; a refusal restores the carried
// recap/checkpoint and leaves the handoffs queued for the next settle/restore.
export async function runSideContextDispatch(entry, deps = {}) {
  if (!entry?.pendingSideContexts?.length) return { status: 'empty' }
  const isBusy = typeof deps.isBusy === 'function' ? deps.isBusy : () => sideContextLaneBusy(entry)
  if (isBusy(entry)) return { status: 'busy' }
  const admission = await deps.ensureHostLane(entry)
  if (typeof deps.isLive === 'function' && !deps.isLive(entry)) return { status: 'unavailable', reason: 'The main terminal closed' }
  if (!admission?.ok) {
    const reason = admission?.reason || 'this computer can’t start another agent yet'
    deps.noteQueued?.(entry, reason)
    return { status: 'refused', reason }
  }
  if (isBusy(entry)) {
    deps.releaseRejected?.(entry, admission)
    return { status: 'busy' }
  }
  if (!entry.pendingSideContexts?.length) return { status: 'empty' }
  const batch = entry.pendingSideContexts.slice(-SIDE_CONTEXT_CAP)
  const basePrompt = sideMainTurnPrompt(batch)
  if (!basePrompt) return { status: 'empty' }
  const preface = takeSideContextTurnPreface(entry)
  const prompt = [preface.recap, preface.checkpoint, basePrompt].filter(Boolean).join('\n\n')
  try {
    // Persist the dispatch intent BEFORE sendTurn so a restart can recover it.
    entry.sideContextsInFlight = batch
    entry.sideContextsInFlightPreface = normalizeSideContextPreface(preface)
    entry._sideContextTurnOutput = false
    deps.flush?.(entry)
    const dispatched = deps.dispatchTurn(entry, prompt)
    if (!dispatched?.accepted) {
      entry.sideContextsInFlight = []
      entry.sideContextsInFlightPreface = null
      entry._sideContextTurnOutput = false
      restoreSideContextTurnPreface(entry, preface)
      deps.releaseRejected?.(entry, admission)
      deps.flush?.(entry)
      const reason = dispatched?.error?.message || 'the main lane runtime did not accept the turn'
      return { status: 'refused', reason }
    }
    entry._sideContextQueuedNotice = null
    entry.sideContextsHold = false
    deps.flush?.(entry)
    return { status: 'dispatched' }
  } catch (error) {
    entry.sideContextsInFlight = []
    entry.sideContextsInFlightPreface = null
    entry._sideContextTurnOutput = false
    restoreSideContextTurnPreface(entry, preface)
    deps.releaseRejected?.(entry, admission)
    deps.flush?.(entry)
    return { status: 'refused', reason: error?.message || 'the main lane runtime did not accept the turn' }
  }
}

// Recheck after the host-admission await in side-handback-request. A person's
// message can start another side-lane turn while we wait; that turn must not
// be mistaken for the handoff turn.
export function sideHandbackAdmission({ live, sameRequest, parentExists, busy, turnRev, baseTurnRev } = {}) {
  if (!live || !sameRequest) return { ok: false, code: 'gone', message: null }
  if (!parentExists) return { ok: false, code: 'parent-gone', message: SIDE_HANDOFF_PARENT_GONE_MESSAGE }
  const currentRev = Number(turnRev) || 0
  const base = Number(baseTurnRev) || 0
  if (busy === true || currentRev !== base) return { ok: false, code: 'busy', message: SIDE_HANDOFF_ADMISSION_BUSY_MESSAGE }
  return { ok: true, code: 'admitted', message: null }
}

// Queue admission for a finished handoff. The queue is never trimmed to make
// room: a fifth handoff is refused visibly instead of silently dropping one.
export function sideHandoffQueueOutcome({ parentExists, pendingCount, cap = SIDE_CONTEXT_CAP } = {}) {
  if (!parentExists) return { action: 'fail', message: SIDE_HANDOFF_PARENT_GONE_MESSAGE }
  if ((Number(pendingCount) || 0) >= cap) return { action: 'refuse', message: SIDE_HANDOFF_QUEUE_FULL_MESSAGE }
  return { action: 'deliver', message: '' }
}

// The single final control line posted on the side lane for one handoff.
export function sideHandoffStatusLine({ status, contextInFlight = false, reason = '' } = {}) {
  if (status === 'dispatched' && contextInFlight) return SIDE_HANDOFF_BROUGHT_LINE
  if (status === 'dispatched' || status === 'busy' || status === 'held') return SIDE_HANDOFF_BUSY_LINE
  const why = String(reason || '').trim().replace(/[.\s]+$/, '')
  return why ? `Queued for main: ${why}.` : 'Queued for main: it retries when main is ready.'
}

// Turn-end handling for a pending side handoff, with injected bridge
// dependencies so the full sequence can be exercised without importing
// bridge.mjs. Mutates entry/parent records like the bridge handler does.
export function handleSideHandbackTurn({
  entry,
  id = entry?.id,
  evt,
  turnActive = false,
  runtime = 'claude',
  log = entry?.log || [],
  resultText = null,
  sessions,
  sideName = 'Side lane',
  sideTask = '',
  stampEvent = (event) => event,
  pushLog = (target, event) => target?.log?.push?.(event),
  bcast = () => {},
  announce = () => {},
  dispatchPendingSideContexts = async () => ({ status: 'busy' }),
} = {}) {
  const request = entry?.sideHandback
  if (!request) return { status: 'ignore' }
  const resolution = resolveSideHandback({ request, evt, turnActive, runtime, log, resultText })
  const postSideLine = (text, extra = {}) => {
    const line = { kind: 'control', text, by: request.by || null, ...extra }
    stampEvent(line); pushLog(entry, line); bcast('code-event', { term: id, evt: line })
  }
  if (resolution.status === 'deliver') {
    entry.sideHandback = null
    const parent = sessions?.get?.(request.parentId) || null
    const queueOutcome = sideHandoffQueueOutcome({ parentExists: !!parent, pendingCount: parent?.pendingSideContexts?.length || 0 })
    if (queueOutcome.action === 'deliver') {
      const context = sideContextBlock({ sideId: id, sideName, task: sideTask, summary: resolution.summary })
      parent.pendingSideContexts = appendSideContext(parent.pendingSideContexts, context, SIDE_CONTEXT_CAP)
      // A new Bring to main is a person's explicit retry: clear a held queue so
      // the kept handoff and this one start together in the same turn.
      parent.sideContextsHold = false
      const handoff = { kind: 'side-handback', sideId: id, sideName: sideName || 'Side lane', task: sideTask || '', text: resolution.summary, by: request.by }
      stampEvent(handoff); pushLog(parent, handoff); bcast('code-event', { term: request.parentId, evt: handoff })
      parent.flush?.()
      const finishStatus = (outcome) => {
        const lineText = sideHandoffStatusLine({
          status: outcome?.status,
          contextInFlight: Array.isArray(parent.sideContextsInFlight) && parent.sideContextsInFlight.includes(context),
          reason: outcome?.reason,
        })
        postSideLine(lineText)
        entry.flush?.(); announce()
      }
      let dispatched
      try { dispatched = Promise.resolve(dispatchPendingSideContexts(parent)) }
      catch (error) { dispatched = Promise.reject(error) }
      dispatched.then(finishStatus, (error) => finishStatus({ status: 'refused', reason: error?.message || 'the handoff could not be started' }))
    } else {
      postSideLine(queueOutcome.message, { tone: 'caution' })
    }
  } else if (resolution.status === 'fail') {
    entry.sideHandback = null
    const parent = sessions?.get?.(request.parentId) || null
    postSideLine(parent ? SIDE_HANDOFF_FAILED_MESSAGE : sideHandoffQueueOutcome({ parentExists: false, pendingCount: 0 }).message)
  } else {
    return resolution
  }
  entry.flush?.(); announce()
  return resolution
}

// A persisted sideHandback means the lane was interrupted while preparing its
// handoff turn. Surface one clear line instead of leaving the lane at
// "Preparing…" forever. `restarted` distinguishes a bridge restart from a
// provider switch or resume recovery.
export function planSideHandbackRestore(sideHandback, { restarted = false } = {}) {
  if (!sideHandback || typeof sideHandback !== 'object' || !sideHandback.parentId) return null
  return {
    action: 'interrupt',
    notice: { kind: 'control', text: restarted ? SIDE_HANDOFF_INTERRUPTED_MESSAGE : SIDE_HANDOFF_INTERRUPTED_RESET_MESSAGE, by: sideHandback.by || null },
    closingBoundary: { kind: 'result', subtype: 'aborted', recovered: true, continuing: false },
    clearRequest: true,
  }
}

// Same scan as bridge restartedTurnOpen: a turn is open when walking back from
// the end reaches assistant/you/tool_result before a terminal boundary.
export function logEndsInOpenTurn(log) {
  const list = Array.isArray(log) ? log : []
  for (let i = list.length - 1; i >= 0; i--) {
    const kind = list[i]?.kind
    if (kind === 'result' || kind === 'error' || kind === 'propose' || kind === 'pool') return false
    if (kind === 'assistant' || kind === 'you' || kind === 'tool_result') return true
  }
  return false
}

// Apply the restored-sideHandback interruption: notice line plus, when the log
// still ends inside an abandoned turn, a closing aborted result so a second
// restart cannot auto-continue the hidden handoff turn.
export function applySideHandbackRestore({
  entry,
  sideHandback,
  restarted = false,
  stampEvent = (event) => event,
  pushLog = (target, event) => target?.log?.push?.(event),
  bcast = () => {},
} = {}) {
  const plan = planSideHandbackRestore(sideHandback, { restarted })
  if (!plan) return null
  const notice = { ...plan.notice }
  stampEvent(notice); pushLog(entry, notice); bcast('code-event', { term: entry?.id, evt: notice })
  if (plan.closingBoundary && logEndsInOpenTurn(entry?.log)) {
    const boundary = { ...plan.closingBoundary }
    stampEvent(boundary); pushLog(entry, boundary); bcast('code-event', { term: entry?.id, evt: boundary })
  }
  return plan
}

// Restore the main-lane handoff queue. In-flight contexts ride the interrupted
// turn only when that turn will really be resumed (native resume, no journal
// recovery). A recap-fallback restore requeues them so the recovered turn's
// settle delivers them once the recap is done.
export function restoreSideContextState({ pending, inFlight, interrupted = false, resumed = true, journalRecovery = false, cap = SIDE_CONTEXT_CAP } = {}) {
  const pendingContexts = restoreSideContexts(pending, inFlight, cap)
  const keepInFlight = interrupted === true && resumed === true && journalRecovery !== true
  const inFlightContexts = keepInFlight && Array.isArray(inFlight) ? inFlight.filter(Boolean).slice(-cap) : []
  return { pending: pendingContexts, inFlight: inFlightContexts }
}

// Whether openStructured may start queued handoffs immediately. Wait only when
// a turn will really run: interrupted recovery, journal recovery (a person's
// resend), or a pending recap that the starting runtime will send by itself
// (an eager Claude/ACP boot). A lazy idle lane or Codex has no idle init turn,
// so the handoff starts at open and carries the recap/checkpoint in that same
// turn (runSideContextDispatch takes them).
export function shouldScheduleSideContextsAtOpen({
  pending,
  recovering = false,
  pendingRecap = false,
  journalRecovery = false,
  pendingInterruptedRecovery = false,
  lazy = true,
  runtime = 'claude',
  held = false,
} = {}) {
  if (!Array.isArray(pending) || !pending.length) return false
  // `interrupted` in the log is not enough to wait: only the restart restore
  // loop that will really run a recovery turn passes `recovering`.
  if (held || recovering || journalRecovery || pendingInterruptedRecovery) return false
  if (pendingRecap && lazy === false && runtime !== 'codex') return false
  return true
}

// Codex native compaction ends without a result event, so the settle call in
// onEvent never runs. Let the compaction finisher restart the queue once the
// lane is idle (the combined recap path is handled by runSideContextDispatch).
export function scheduleQueuedHandoffsAfterCompaction(entry, schedulePending) {
  if (!entry || entry.session?.turnActive === true) return false
  if (typeof schedulePending === 'function') schedulePending(entry)
  return true
}

export function sideMainTurnPrompt(contexts) {
  const handoffs = (Array.isArray(contexts) ? contexts : []).filter(Boolean)
  if (!handoffs.length) return ''
  return `${SIDE_MAIN_TURN_PROMPT}\n\n${handoffs.join('\n\n')}`
}
