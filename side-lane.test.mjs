import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  SIDE_CONTEXT_CAP,
  SIDE_CONTEXT_SUMMARY_CAP,
  SIDE_HANDOFF_BROUGHT_LINE,
  SIDE_HANDOFF_BUSY_LINE,
  SIDE_HANDOFF_INTERRUPTED_MESSAGE,
  SIDE_HANDOFF_INTERRUPTED_RESET_MESSAGE,
  SIDE_HANDOFF_PROMPT,
  SIDE_HANDOFF_QUEUE_FULL_MESSAGE,
  SIDE_RECAP_CAP,
  acknowledgeSideContexts,
  appendSideContext,
  applySideHandbackRestore,
  handoffCaptureEvent,
  handoffCapturedText,
  handoffTurnOutcome,
  handleSideHandbackTurn,
  logEndsInOpenTurn,
  planSideHandbackRestore,
  resolveSideHandback,
  restoreSideContextState,
  restoreSideContexts,
  runSideContextDispatch,
  selectHandoffSummary,
  shouldScheduleSideContextsAtOpen,
  sideContextAckOnEvent,
  sideContextBlock,
  sideContextLaneBusy,
  sideHandbackAdmission,
  sideHandoffQueueOutcome,
  sideHandoffStatusLine,
  sideMainTurnPrompt,
  sideSnapshot,
  startHandoffCapture,
  takeCarriedSideContexts,
} from './side-lane.mjs'

const bridgeSource = readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')

const assistant = (text, extra = {}) => ({ kind: 'assistant', blocks: [{ type: 'text', text }], parentToolUseId: null, ...extra })
const toolUse = (extra = {}) => ({ kind: 'assistant', blocks: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }], parentToolUseId: null, ...extra })
const toolResult = (extra = {}) => ({ kind: 'tool_result', toolUseId: 't1', content: [{ type: 'text', text: 'ok' }], parentToolUseId: null, ...extra })

function captureEvents(events, afterSeq = 0) {
  let state = startHandoffCapture()
  for (const event of events) {
    if (Number.isFinite(afterSeq) && Number.isFinite(event?.seq) && event.seq <= afterSeq) continue
    state = handoffCaptureEvent(state, event)
  }
  return state
}

const settle = async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }

function turnHarness({ requestRev = 5, parentQueue = [], turnActive = true, runtime = 'claude', dispatch } = {}) {
  const parent = { id: 'main', log: [], pendingSideContexts: [...parentQueue], sideContextsInFlight: [], flush() {} }
  const entry = {
    id: 'side-1', runtime, log: [], sideTask: 'Why does the CI cache miss?',
    session: { turnActive },
    sideHandback: { parentId: 'main', by: 'Ada', afterSeq: 0, turnRev: requestRev, capture: startHandoffCapture() },
    flush() {},
  }
  const sessions = new Map([['main', parent], ['side-1', entry]])
  let dispatches = 0
  const deps = {
    entry, id: 'side-1', sessions, sideName: 'Side · CI cache', sideTask: entry.sideTask,
    stampEvent: (event) => event,
    pushLog: (target, event) => { target.log.push(event) },
    bcast: () => {},
    announce: () => {},
    dispatchPendingSideContexts: dispatch || (async (target) => {
      dispatches += 1
      target.sideContextsInFlight = [...target.pendingSideContexts]
      return { status: 'dispatched' }
    }),
  }
  const send = (evt, overrides = {}) => {
    if (entry.sideHandback) entry.sideHandback.capture = handoffCaptureEvent(entry.sideHandback.capture, evt)
    return handleSideHandbackTurn({
      ...deps,
      evt,
      turnActive: overrides.turnActive ?? entry.session.turnActive,
      runtime: overrides.runtime ?? runtime,
      resultText: evt?.resultText ?? null,
    })
  }
  return { entry, parent, sessions, send, dispatches: () => dispatches }
}

const answer = '## Conclusion\nThe cache misses because the lockfile is hashed before patching.\n\n## Evidence\n1. CI logs show a different hash.'

test('side snapshot is bounded and text-only', () => {
  const log = Array.from({ length: 80 }, (_, i) => ({
    kind: i % 2 ? 'assistant' : 'you',
    text: i % 2 ? undefined : `question ${i} ${'x'.repeat(300)}`,
    blocks: i % 2 ? [{ type: 'text', text: `answer ${i} ${'y'.repeat(300)}` }, { type: 'tool_use', name: 'Bash' }] : undefined,
  }))
  const recap = sideSnapshot(log)
  assert.ok(recap.length <= SIDE_RECAP_CAP + 700, `framing stays close to cap (${recap.length})`)
  assert.doesNotMatch(recap, /tool_use|Bash/)
  assert.doesNotMatch(recap, /deterministic checkpoint/i)
  assert.match(recap, /SIDE CONTEXT: bounded snapshot from the parent terminal/)
  assert.match(recap, /side task is the sole active assignment/i)
  assert.doesNotMatch(recap, /after a model\/provider switch|memory was reset by the switch/i)
  assert.match(recap, /answer 79/)
})

test('handoff prompt asks for fixed markdown sections and stays short', () => {
  for (const heading of ['## Conclusion', '## Evidence', '## Changed', '## Open', '## Next']) {
    assert.ok(SIDE_HANDOFF_PROMPT.includes(heading), `prompt includes ${heading}`)
  }
  assert.match(SIDE_HANDOFF_PROMPT, /200 words or fewer/i)
  assert.match(SIDE_HANDOFF_PROMPT, /Changed\s*\n.*only if something changed/i)
})

// ── Capture and selection ──────────────────────────────────────────────────
test('long multi-line result keeps markdown and newlines through the turn', () => {
  const full = [
    '## Conclusion',
    'Live read works.',
    '',
    '## Evidence',
    '1. **npm run patch** rewrites the lockfile after the hash step.',
    '2. `scripts/cache-key.mjs` hashes the file before patching.',
    '3. Restoring the old hash step removed the cache miss in a dry run.',
    '',
    '## Next',
    '- ship it',
  ].join('\n')
  const request = { parentId: 'main', by: 'Ada', afterSeq: 0, turnRev: 7, capture: startHandoffCapture() }
  const capped = full.replace(/\s+/g, ' ').trim().slice(0, 200)
  for (const evt of [{ ...assistant(full), turnRev: 7 }, { kind: 'result', subtype: 'success', turnRev: 7, resultText: capped }]) {
    request.capture = handoffCaptureEvent(request.capture, evt)
  }
  const resolution = resolveSideHandback({ request, evt: { kind: 'result', subtype: 'success', turnRev: 7, resultText: capped }, runtime: 'claude', log: [] })
  assert.equal(resolution.status, 'deliver')
  assert.equal(resolution.summary, full)
  assert.ok(resolution.summary.length > 200)
})

test('final text captured from events delivers even when resultText is null and log is empty (image still uploading)', () => {
  const final = '## Conclusion\nDelivered while an image upload was pending.\n\n## Evidence\n1. Captured from the event stream.'
  const request = { parentId: 'main', by: 'Ada', afterSeq: 0, turnRev: 3, capture: startHandoffCapture() }
  request.capture = handoffCaptureEvent(request.capture, { ...assistant(final), turnRev: 3 })
  const resolution = resolveSideHandback({ request, evt: { kind: 'result', subtype: 'success', turnRev: 3, resultText: null }, runtime: 'claude', log: [] })
  assert.equal(resolution.status, 'deliver')
  assert.equal(resolution.summary, final)
})

test('narration and subagent text are excluded from the handoff answer', () => {
  const events = [
    assistant('Let me check the code first.'),
    toolUse(),
    assistant('subagent says secret nonsense', { parentToolUseId: 'agent-1' }),
    toolResult({ parentToolUseId: 'agent-1' }),
    toolResult(),
    assistant('Found it: the flag lives in config.js.'),
  ]
  const captured = handoffCapturedText(captureEvents(events))
  assert.equal(captured, 'Found it: the flag lives in config.js.')
  assert.doesNotMatch(captured, /Let me check|subagent/i)
  assert.equal(selectHandoffSummary({ captured: '', runtime: 'claude', log: events }), 'Found it: the flag lives in config.js.')
})

test('answer followed by a trailing tool call keeps the answer as fallback', () => {
  // REPRODUCED in round 2: the final answer came first, then a TodoWrite tool
  // update with no prose after it; the capture must not go empty.
  const events = [
    assistant(answer),
    { kind: 'assistant', blocks: [{ type: 'tool_use', id: 'todo', name: 'TodoWrite', input: { todos: [] } }], parentToolUseId: null },
    toolResult(),
  ]
  const state = captureEvents(events)
  assert.equal(handoffCapturedText(state), answer)
  const request = { parentId: 'main', by: 'Ada', afterSeq: 0, turnRev: 5, capture: state }
  const resolution = resolveSideHandback({ request, evt: { kind: 'result', subtype: 'success', turnRev: 5 }, runtime: 'claude', log: [] })
  assert.equal(resolution.status, 'deliver')
  assert.equal(resolution.summary, answer)
  // Later prose after the tool call wins over the fallback, so narration is
  // still excluded when a later answer exists.
  const later = handoffCapturedText(captureEvents([assistant(answer), toolUse(), toolResult(), assistant('Final correction.')]))
  assert.equal(later, 'Final correction.')
})

test('clipped Claude resultText is never used as the handoff summary', () => {
  const clipped = 'The cache misses because the lockfile hash is computed before the patch step. CI logs show a different hash after patching. Three causes exist: 1. Orde'
  assert.equal(selectHandoffSummary({ captured: '', runtime: 'claude', resultText: clipped, log: [] }), '')
  assert.equal(selectHandoffSummary({ captured: 'Full answer\n\nwith lines', runtime: 'claude', resultText: clipped, log: [] }), 'Full answer\n\nwith lines')
  assert.equal(selectHandoffSummary({ captured: '', runtime: 'hermes', resultText: 'Hermes handoff', log: [] }), 'Hermes handoff')
})

test('multiple text blocks in the final message are joined without losing markdown', () => {
  const state = captureEvents([assistant('Part one'), assistant('Part two')])
  assert.equal(handoffCapturedText(state), 'Part one\n\nPart two')
  const afterTool = captureEvents([assistant('narration'), toolUse(), assistant('answer one'), assistant('answer two')])
  assert.equal(handoffCapturedText(afterTool), 'answer one\n\nanswer two')
})

// ── Terminal classification and resolution ──────────────────────────────────
test('recoverable error keeps the request only while turnActive is still true', () => {
  const request = { parentId: 'main', by: 'Ada', afterSeq: 0, turnRev: 4, capture: startHandoffCapture() }
  request.capture = handoffCaptureEvent(request.capture, { ...assistant('## Conclusion\nStill delivered after a stall.'), turnRev: 4 })
  assert.equal(handoffTurnOutcome({ kind: 'error', recoverable: true }, { turnActive: true }), 'continue')
  assert.equal(handoffTurnOutcome({ kind: 'error', recoverable: true }, { turnActive: false }), 'failed')
  const stalled = resolveSideHandback({ request, evt: { kind: 'error', recoverable: true, turnRev: 4 }, turnActive: true, runtime: 'claude', log: [] })
  assert.equal(stalled.status, 'continue')
  const delivered = resolveSideHandback({ request, evt: { kind: 'result', subtype: 'success', turnRev: 4 }, turnActive: false, runtime: 'claude', log: [] })
  assert.equal(delivered.status, 'deliver')
})

test('a recoverable error that ends the turn fails visibly and clears the request', () => {
  // REPRODUCED in round 2: Hermes/Antigravity/Codex/resilient Claude emit a
  // recoverable error after clearing turnActive, with no result after it.
  const harness = turnHarness()
  harness.send({ kind: 'assistant', blocks: [{ type: 'text', text: answer }], parentToolUseId: null, turnRev: 5 })
  harness.send({ kind: 'error', recoverable: true, turnRev: 5, message: 'turn failed' }, { turnActive: false })
  assert.equal(harness.entry.sideHandback, null)
  assert.equal(harness.parent.pendingSideContexts.length, 0)
  assert.match(harness.entry.log.at(-1).text, /Couldn’t prepare a handoff/)
})

test('a later turn revision fails the request visibly; an earlier one is ignored', () => {
  // REPRODUCED in round 2: a person's steer bumps the revision (5 -> 6); the
  // old request must not stick or silently wait forever.
  const harness = turnHarness({ requestRev: 5 })
  harness.send({ kind: 'assistant', blocks: [{ type: 'text', text: answer }], parentToolUseId: null, turnRev: 5 })
  harness.send({ kind: 'result', subtype: 'success', turnRev: 6 }, { turnActive: false })
  assert.equal(harness.entry.sideHandback, null)
  assert.equal(harness.parent.pendingSideContexts.length, 0)
  assert.match(harness.entry.log.at(-1).text, /Couldn’t prepare a handoff/)

  const earlier = turnHarness({ requestRev: 5 })
  const res = earlier.send({ kind: 'result', subtype: 'success', turnRev: 4 }, { turnActive: false })
  assert.equal(res.status, 'ignore')
  assert.ok(earlier.entry.sideHandback, 'an earlier revision does not clear the request')
  assert.equal(earlier.parent.pendingSideContexts.length, 0)
})

test('a Hermes queued result with the request own revision delivers once; a later queued result cannot satisfy it', async () => {
  const harness = turnHarness({ requestRev: 5, runtime: 'hermes' })
  harness.send({ kind: 'assistant', blocks: [{ type: 'text', text: answer }], parentToolUseId: null, turnRev: 5 })
  // The queued message is a separate turn with a new revision; this result is
  // the end of the handoff turn even when continuesQueued was true on it.
  harness.send({ kind: 'result', subtype: 'success', turnRev: 5, continuesQueued: true }, { turnActive: true })
  await settle()
  assert.equal(harness.entry.sideHandback, null)
  assert.equal(harness.parent.pendingSideContexts.length, 1)
  assert.equal(harness.parent.log.filter((event) => event.kind === 'side-handback').length, 1)
  assert.equal(harness.entry.log.at(-1).text, SIDE_HANDOFF_BROUGHT_LINE)
  // The queued turn's own result (rev 6) cannot create a second card.
  harness.send({ kind: 'result', subtype: 'success', turnRev: 6 }, { turnActive: true })
  await settle()
  assert.equal(harness.parent.pendingSideContexts.length, 1)
  assert.equal(harness.parent.log.filter((event) => event.kind === 'side-handback').length, 1)
})

test('terminal error clears the request and failed results fail visibly', () => {
  const request = { parentId: 'main', by: 'Ada', afterSeq: 0, turnRev: 6, capture: startHandoffCapture() }
  const res = resolveSideHandback({ request, evt: { kind: 'error', message: 'boom', turnRev: 6 }, turnActive: false, runtime: 'claude', log: [] })
  assert.deepEqual(res, { status: 'fail', reason: 'turn-failed' })
  const failedResult = resolveSideHandback({ request, evt: { kind: 'result', subtype: 'error_during_execution', turnRev: 6 }, turnActive: false, runtime: 'hermes', log: [] })
  assert.deepEqual(failedResult, { status: 'fail', reason: 'turn-failed' })
})

test('a result from another turn cannot satisfy the request (turnRev tie)', () => {
  const request = { parentId: 'main', by: 'Ada', afterSeq: 0, turnRev: 12, capture: startHandoffCapture() }
  request.capture = handoffCaptureEvent(request.capture, { ...assistant('answer'), turnRev: 12 })
  const other = resolveSideHandback({ request, evt: { kind: 'result', subtype: 'success', turnRev: 11 }, runtime: 'claude', log: [] })
  assert.equal(other.status, 'ignore')
  const own = resolveSideHandback({ request, evt: { kind: 'result', subtype: 'success', turnRev: 12 }, runtime: 'claude', log: [] })
  assert.equal(own.status, 'deliver')
})

// ── Restarts and persistence ────────────────────────────────────────────────
test('restart while the side lane is preparing surfaces one clear interrupted line and closes the turn', () => {
  const plan = planSideHandbackRestore({ parentId: 'main', by: 'Ada', afterSeq: 4, turnRev: 2 }, { restarted: true })
  assert.equal(plan.action, 'interrupt')
  assert.equal(plan.clearRequest, true)
  assert.equal(plan.notice.text, SIDE_HANDOFF_INTERRUPTED_MESSAGE)
  assert.match(plan.notice.text, /restart interrupted the handoff.*press Bring to main again/i)
  assert.equal(planSideHandbackRestore(null), null)
})

test('provider switch and reopen say interrupted, not interrupted by a restart', () => {
  const plan = planSideHandbackRestore({ parentId: 'main', by: 'Ada' })
  assert.equal(plan.notice.text, SIDE_HANDOFF_INTERRUPTED_RESET_MESSAGE)
  assert.equal(plan.notice.text, 'Handoff interrupted. Press Bring to main again.')
})

test('interrupted side handoff writes a closing boundary so a second restart cannot auto-continue', () => {
  const entry = { id: 'side-1', log: [{ kind: 'you', text: 'why is CI slow' }, { kind: 'assistant', blocks: [{ type: 'text', text: 'partial answer' }] }, { kind: 'control', text: 'Preparing a compact handoff for main…' }] }
  const plan = applySideHandbackRestore({ entry, sideHandback: { parentId: 'main', by: 'Ada' }, restarted: true, pushLog: (target, event) => target.log.push(event) })
  assert.equal(plan.action, 'interrupt')
  assert.equal(entry.log.at(-2).text, SIDE_HANDOFF_INTERRUPTED_MESSAGE)
  assert.equal(entry.log.at(-1).kind, 'result')
  assert.equal(entry.log.at(-1).subtype, 'aborted')
  assert.equal(logEndsInOpenTurn(entry.log), false)
  // Second restart sees a closed turn and no pending request: no hidden continue.
  assert.equal(planSideHandbackRestore(null), null)
  assert.equal(logEndsInOpenTurn(entry.log), false)
})

test('restart with a queued handoff keeps it queued and waits while the turn is recovered', () => {
  const ctx = 'handoff queued'
  const restored = restoreSideContextState({ pending: [ctx], inFlight: [], interrupted: true, resumed: true })
  assert.deepEqual(restored.pending, [ctx])
  assert.deepEqual(restored.inFlight, [])
  // Not scheduled at open while the interrupted turn is being recovered.
  assert.equal(shouldScheduleSideContextsAtOpen({ pending: [ctx], recovering: true, pendingRecap: false }), false)
  // An idle lazy lane with a recap starts the handoff at open (combined turn).
  assert.equal(shouldScheduleSideContextsAtOpen({ pending: [ctx], interrupted: false, pendingRecap: true, lazy: true }), true)
  // An eager non-Codex boot sends the recap itself; wait for its settle.
  assert.equal(shouldScheduleSideContextsAtOpen({ pending: [ctx], interrupted: false, pendingRecap: true, lazy: false, runtime: 'claude' }), false)
  // Codex has no idle init event, so combine.
  assert.equal(shouldScheduleSideContextsAtOpen({ pending: [ctx], interrupted: false, pendingRecap: true, lazy: false, runtime: 'codex' }), true)
  assert.equal(shouldScheduleSideContextsAtOpen({ pending: [ctx], interrupted: false, pendingRecap: true, journalRecovery: true }), false)
  assert.equal(shouldScheduleSideContextsAtOpen({ pending: [ctx], interrupted: false, pendingRecap: false }), true)
  // The recovered turn's settle dispatches it, once.
  assert.deepEqual(acknowledgeSideContexts(restored.pending, [ctx]), [])
})

test('non-resumable restore requeues in-flight handoff and delivers after the recovered turn settles', () => {
  const ctx = 'handoff in flight'
  const restored = restoreSideContextState({ pending: [ctx], inFlight: [ctx], interrupted: true, resumed: false })
  assert.deepEqual(restored.pending, [ctx])
  assert.deepEqual(restored.inFlight, [], 'recap fallback must requeue, not keep in flight')
  assert.equal(shouldScheduleSideContextsAtOpen({ pending: restored.pending, recovering: true, pendingRecap: true }), false)
  const journal = restoreSideContextState({ pending: [ctx], inFlight: [ctx], interrupted: true, resumed: true, journalRecovery: true })
  assert.deepEqual(journal.inFlight, [], 'journal recovery must requeue')
  // After the restored turn settles: dispatch once and acknowledge.
  const entry = { id: 'main', pendingSideContexts: restored.pending, sideContextsInFlight: restored.inFlight, flush() {}, session: { sendTurn() { return true } } }
  let sent = 0
  return runSideContextDispatch(entry, {
    ensureHostLane: async () => ({ ok: true }),
    dispatchTurn: () => { sent += 1; return { accepted: true } },
    flush: () => {},
  }).then((outcome) => {
    assert.equal(outcome.status, 'dispatched')
    assert.equal(sent, 1)
    assert.deepEqual(entry.sideContextsInFlight, [ctx])
    assert.equal(sideContextAckOnEvent(entry, { kind: 'result', subtype: 'success' }, { turnActive: false }), true)
    assert.deepEqual(entry.pendingSideContexts, [])
    assert.deepEqual(entry.sideContextsInFlight, [])
  })
})

test('resumed interrupted main keeps in-flight handoff attached to the resumed turn', () => {
  const ctx = 'handoff in flight'
  const resumed = restoreSideContextState({ pending: [ctx], inFlight: [ctx], interrupted: true, resumed: true })
  assert.deepEqual(resumed.pending, [ctx])
  assert.deepEqual(resumed.inFlight, [ctx])
  const entry = { pendingSideContexts: [...resumed.pending], sideContextsInFlight: [...resumed.inFlight] }
  // A non-terminal error during the resumed turn keeps it in flight.
  assert.equal(sideContextAckOnEvent(entry, { kind: 'error', recoverable: true }, { turnActive: true }), false)
  assert.deepEqual(entry.pendingSideContexts, [ctx])
  assert.deepEqual(entry.sideContextsInFlight, [ctx])
  assert.equal(sideContextAckOnEvent(entry, { kind: 'result', subtype: 'success' }, { turnActive: false }), true)
  assert.deepEqual(entry.pendingSideContexts, [])
  assert.deepEqual(entry.sideContextsInFlight, [])
})

test('typed-while-working carry skips in-flight handoffs and leaves the in-flight record alone', () => {
  // REPRODUCED in round 2: pendingSideContexts kept in-flight H1, so the
  // human-turn carry re-sent H1 and wiped sideContextsInFlight.
  assert.deepEqual(takeCarriedSideContexts(['H1'], ['H1']), { carried: [], remaining: ['H1'] })
  assert.deepEqual(takeCarriedSideContexts(['H1', 'H2'], ['H1']), { carried: ['H2'], remaining: ['H1'] })
  assert.deepEqual(takeCarriedSideContexts(['H1'], []), { carried: ['H1'], remaining: [] })
})

// ── Dispatch flow and queue ─────────────────────────────────────────────────
test('idle main with a waiting approval card is not busy and dispatches the handoff', async () => {
  // REPRODUCED in round 2: entry.pending.size made an idle lane look busy, so
  // the handoff sat on "Queued…" and never retried when the card was answered.
  const entry = {
    id: 'main', log: [], pendingSideContexts: ['H1'], sideContextsInFlight: [],
    pending: new Map([['card-1', { payload: {} }]]),
    _busyAnn: false, session: { turnActive: false, sendTurn() { return true } }, flush() {},
  }
  assert.equal(sideContextLaneBusy(entry, { laneBusy: (target) => target._busyAnn || target.session.turnActive }), false)
  let prompt = ''
  const outcome = await runSideContextDispatch(entry, {
    ensureHostLane: async () => ({ ok: true }),
    dispatchTurn: (target, text) => { prompt = text; return { accepted: true } },
    flush: () => {},
  })
  assert.equal(outcome.status, 'dispatched')
  assert.match(prompt, /H1/)
  assert.deepEqual(entry.sideContextsInFlight, ['H1'])
  assert.deepEqual(entry.pendingSideContexts, ['H1'])
})

test('runSideContextDispatch persists in-flight before sendTurn and keeps queued on capacity or runtime refusal', async () => {
  const makeEntry = () => ({ id: 'main', log: [], pendingSideContexts: ['H1'], sideContextsInFlight: [], flush() {}, session: { turnActive: false } })
  const events = []
  const okEntry = makeEntry()
  const ok = await runSideContextDispatch(okEntry, {
    ensureHostLane: async () => ({ ok: true }),
    dispatchTurn: (target, prompt) => { events.push(['send', [...target.sideContextsInFlight], prompt.includes('H1')]); return { accepted: true } },
    flush: (target) => events.push(['flush', [...target.sideContextsInFlight]]),
  })
  assert.equal(ok.status, 'dispatched')
  const firstSend = events.findIndex(([kind]) => kind === 'send')
  assert.ok(events.slice(0, firstSend).some(([kind, flight]) => kind === 'flush' && flight.length === 1), 'in-flight flushed before sendTurn')

  const refusedEntry = makeEntry()
  const capacity = await runSideContextDispatch(refusedEntry, {
    ensureHostLane: async () => ({ ok: false, reason: 'host runtime capacity is full' }),
    dispatchTurn: () => { throw new Error('must not send') },
    noteQueued: (target, reason) => { target.notice = reason },
    flush: () => {},
  })
  assert.equal(capacity.status, 'refused')
  assert.deepEqual(refusedEntry.pendingSideContexts, ['H1'])
  assert.deepEqual(refusedEntry.sideContextsInFlight, [])
  assert.match(refusedEntry.notice, /capacity is full/)

  const runtimeEntry = makeEntry()
  const runtimeRefusal = await runSideContextDispatch(runtimeEntry, {
    ensureHostLane: async () => ({ ok: true }),
    dispatchTurn: () => ({ accepted: false, error: new Error('runtime busy') }),
    releaseRejected: () => {},
    flush: () => {},
  })
  assert.equal(runtimeRefusal.status, 'refused')
  assert.deepEqual(runtimeEntry.pendingSideContexts, ['H1'])
  assert.deepEqual(runtimeEntry.sideContextsInFlight, [])
})

test('sideContextLaneBusy is false for a really idle main and true for busy/in-flight', () => {
  const base = { pendingSideContexts: [], sideContextsInFlight: [], session: { turnActive: false }, _busyAnn: false }
  assert.equal(sideContextLaneBusy(base), false)
  assert.equal(sideContextLaneBusy({ ...base, session: { turnActive: true } }), true)
  assert.equal(sideContextLaneBusy({ ...base, sideContextsInFlight: ['H1'] }), true)
  assert.equal(sideContextLaneBusy({ ...base, _initialDispatchPending: true }), true)
  assert.equal(sideContextLaneBusy({ ...base, pending: new Map([['card', {}]]) }), false)
})

test('appendSideContext refuses a fifth handoff instead of dropping the oldest', () => {
  let queue = []
  for (const c of ['a', 'b', 'c', 'd']) queue = appendSideContext(queue, c)
  assert.equal(queue.length, SIDE_CONTEXT_CAP)
  assert.deepEqual(appendSideContext(queue, 'e'), ['a', 'b', 'c', 'd'])
  assert.equal(sideHandoffQueueOutcome({ parentExists: true, pendingCount: queue.length }).action, 'refuse')
  assert.equal(sideHandoffQueueOutcome({ parentExists: true, pendingCount: queue.length }).message, SIDE_HANDOFF_QUEUE_FULL_MESSAGE)
  assert.equal(sideHandoffQueueOutcome({ parentExists: false, pendingCount: 0 }).action, 'fail')
  assert.equal(sideHandoffQueueOutcome({ parentExists: true, pendingCount: 3 }).action, 'deliver')
})

test('handleSideHandbackTurn refuses a fifth handoff visibly without a card', async () => {
  const harness = turnHarness({ parentQueue: ['q1', 'q2', 'q3', 'q4'] })
  harness.send({ kind: 'assistant', blocks: [{ type: 'text', text: answer }], parentToolUseId: null, turnRev: 5 })
  harness.send({ kind: 'result', subtype: 'success', turnRev: 5 }, { turnActive: false })
  await settle()
  assert.equal(harness.entry.sideHandback, null)
  assert.equal(harness.parent.pendingSideContexts.length, 4)
  assert.equal(harness.parent.log.filter((event) => event.kind === 'side-handback').length, 0)
  assert.equal(harness.entry.log.at(-1).text, SIDE_HANDOFF_QUEUE_FULL_MESSAGE)
})

test('status line is truthful: brought only when main accepted this handoff', () => {
  assert.equal(sideHandoffStatusLine({ status: 'dispatched', contextInFlight: true }), SIDE_HANDOFF_BROUGHT_LINE)
  assert.equal(sideHandoffStatusLine({ status: 'busy' }), SIDE_HANDOFF_BUSY_LINE)
  assert.equal(sideHandoffStatusLine({ status: 'dispatched', contextInFlight: false }), SIDE_HANDOFF_BUSY_LINE)
  assert.equal(sideHandoffStatusLine({ status: 'refused', reason: 'host runtime capacity is full.' }), 'Queued for main: host runtime capacity is full.')
  assert.equal(sideHandoffStatusLine({ status: 'unavailable', reason: '' }), 'Queued for main: it retries when main is ready.')
})

test("a person's turn during admission cancels with a clear reason", () => {
  const base = { live: true, sameRequest: true, parentExists: true, busy: false, turnRev: 3, baseTurnRev: 3 }
  assert.equal(sideHandbackAdmission(base).ok, true)
  const busy = sideHandbackAdmission({ ...base, busy: true })
  assert.equal(busy.ok, false)
  assert.equal(busy.code, 'busy')
  assert.match(busy.message, /new turn started/i)
  assert.equal(sideHandbackAdmission({ ...base, turnRev: 4 }).ok, false)
  assert.equal(sideHandbackAdmission({ ...base, parentExists: false }).code, 'parent-gone')
  assert.equal(sideHandbackAdmission({ ...base, live: false }).code, 'gone')
})

// ── Context block cap and completion note ──────────────────────────────────
test('sideContextBlock is source-attributed, complete when full, and points to read_terminal only for missing detail', () => {
  const text = sideContextBlock({ sideId: '12345678-abcd', sideName: 'Side · auth race', task: 'Inspect auth', summary: 'Race confirmed.' })
  assert.match(text, /Side · auth race \(12345678\)/)
  assert.match(text, /Task: Inspect auth/)
  assert.match(text, /Race confirmed\./)
  assert.match(text, /handoff above is complete/i)
  assert.match(text, /read_terminal on this side lane only if you need missing detail/i)
})

test('sideContextBlock caps injected text with an explicit marker and no completeness claim', () => {
  const long = `## Conclusion\n${'word '.repeat(1500)}`
  const text = sideContextBlock({ sideId: 'abcdef123456', sideName: 'Side · long', task: 'Long task', summary: long })
  assert.match(text, /\[shortened, full text in side lane abcdef12\]/)
  assert.ok(text.length < SIDE_CONTEXT_SUMMARY_CAP + 600, `bounded (${text.length})`)
  assert.ok(text.indexOf('[shortened') < text.indexOf('--- end side-lane handoff ---'))
  assert.doesNotMatch(text, /handoff above is complete/i)
})

test('restoreSideContexts puts in-flight records back without duplicates', () => {
  assert.deepEqual(restoreSideContexts(['a'], ['a', 'b']), ['a', 'b'])
  assert.deepEqual(restoreSideContexts([], ['x']), ['x'])
})

test('bridge wiring uses side-lane orchestration and persists side state', () => {
  const start = bridgeSource.indexOf("event: 'term-open'")
  const end = bridgeSource.indexOf("event: 'term-close'", start)
  const handler = bridgeSource.slice(start, end)
  assert.match(handler, /runtime = parent\.runtime \|\| runtime/)
  assert.match(handler, /rolePrompt: sideParent \? SIDE_ROLE_PROMPT : undefined/)
  assert.match(bridgeSource, /sideParent: s\.sideParent/)
  assert.match(bridgeSource, /sideHandback: entry\.sideHandback \?/)
  assert.match(bridgeSource, /sideContextsInFlight: entry\.sideContextsInFlight/)
  assert.match(bridgeSource, /handleSideHandbackTurn\(\{/)
  assert.match(bridgeSource, /runSideContextDispatch\(entry, \{/)
  assert.match(bridgeSource, /applySideContextTerminal\(entry, evt, \{/)
  assert.match(bridgeSource, /sideContextsHold: entry\.sideContextsHold === true/)
  assert.match(bridgeSource, /takeCarriedSideContexts\(s\.pendingSideContexts, s\.sideContextsInFlight\)/)
  assert.match(bridgeSource, /applySideHandbackRestore\(/)
  assert.match(bridgeSource, /shouldScheduleSideContextsAtOpen\(/)
  assert.match(bridgeSource, /sideHandbackAdmission\(/)
  assert.match(bridgeSource, /s\.sideContextsInFlight = \[\]/)
  assert.match(bridgeSource, /sideHandbackRestart: true/)
  assert.equal(sideMainTurnPrompt([]), '')
})
