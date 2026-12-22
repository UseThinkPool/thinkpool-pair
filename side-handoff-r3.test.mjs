import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as L from './side-lane.mjs'
import { startHermesSession } from './hermes-session.mjs'
import { startOpenCodeSession } from './opencode-session.mjs'
import { resolveIdleRestoreCarry } from './recap.mjs'

const bridgeSource = readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(predicate, timeoutMs = 5000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await sleep(10)
  }
  return predicate()
}

function cut(a, b) {
  const i = bridgeSource.indexOf(a)
  const z = bridgeSource.indexOf(b, i)
  if (i < 0 || z < 0) throw new Error('missing block: ' + a)
  return bridgeSource.slice(i, z)
}

// ── Item 2a: terminal failure before main received the handoff ──────────────
test('a runtime that fails to start keeps H1 queued, and the next successful turn delivers it exactly once', async () => {
  const dead = () => ({
    alive: false, start() {}, end() {}, async notify() {}, async request(m) { throw new Error('spawn failed at ' + m) },
  })
  for (const [runtime, start] of [['opencode', startOpenCodeSession], ['hermes', startHermesSession]]) {
    const entry = {
      id: 'main-' + runtime, runtime, log: [], pending: new Map(),
      pendingSideContexts: ['H1'], sideContextsInFlight: [], sideContextsHold: false,
      flush() {}, session: null,
    }
    const wire = (evt) => {
      if (entry.sideContextsInFlight?.length && (evt.kind === 'assistant' || evt.kind === 'tool_result') && !evt.parentToolUseId) {
        entry._sideContextTurnOutput = true
      }
      if (evt.kind !== 'result' && evt.kind !== 'error') return
      const action = L.applySideContextTerminal(entry, evt, {
        turnActive: entry.session?.turnActive === true,
        hadOutput: entry._sideContextTurnOutput === true,
      })
      if (action === 'keep-pending') {
        entry.sideContextsHold = true
        entry.log.push({ kind: 'control', text: L.SIDE_CONTEXT_KEPT_MESSAGE, tone: 'caution' })
      }
    }
    entry.session = start({
      cwd: '/tmp', lazy: true,
      clientFactory: () => dead(),
      onEvent: wire,
    })
    const first = await L.runSideContextDispatch(entry, {
      ensureHostLane: async () => ({ ok: true }),
      dispatchTurn: (target, prompt) => ({ accepted: target.session.sendTurn(prompt) !== false }),
      flush: () => {},
    })
    assert.equal(first.status, 'dispatched')
    await waitFor(() => entry.sideContextsInFlight.length === 0 && entry.log.some((e) => e.kind === 'control'))
    assert.deepEqual(entry.pendingSideContexts, ['H1'], `${runtime}: handoff stays queued after the failed start`)
    assert.deepEqual(entry.sideContextsInFlight, [], `${runtime}: in-flight cleared`)
    assert.equal(entry.sideContextsHold, true, `${runtime}: held for the next message`)
    assert.ok(entry.log.some((e) => e.kind === 'control' && e.text === L.SIDE_CONTEXT_KEPT_MESSAGE), `${runtime}: main gets one clear line`)
    assert.equal(L.sideContextLaneBusy(entry, { laneBusy: (e) => e.session?.turnActive === true }), false)
    entry.session.end()

    // Next successful turn: H1 is dispatched once and acknowledged once.
    entry.sideContextsHold = false // a new turn clears the hold
    let sends = 0
    const second = await L.runSideContextDispatch(entry, {
      ensureHostLane: async () => ({ ok: true }),
      dispatchTurn: () => { sends += 1; return { accepted: true } },
      flush: () => {},
    })
    assert.equal(second.status, 'dispatched', `${runtime}: later turn delivers H1`)
    assert.equal(sends, 1)
    assert.deepEqual(entry.sideContextsInFlight, ['H1'])
    const acked = L.applySideContextTerminal(entry, { kind: 'result', subtype: 'success' }, { turnActive: false, hadOutput: true })
    assert.equal(acked, 'acknowledge')
    assert.deepEqual(entry.pendingSideContexts, [])
    assert.deepEqual(entry.sideContextsInFlight, [])
    const third = await L.runSideContextDispatch(entry, {
      ensureHostLane: async () => ({ ok: true }),
      dispatchTurn: () => { sends += 1; return { accepted: true } },
      flush: () => {},
    })
    assert.equal(third.status, 'empty')
    assert.equal(sends, 1, `${runtime}: delivered exactly once`)
  }
})

test('terminal failure keeps pending only without output; output or Stop acknowledges as before', () => {
  const make = () => ({ pendingSideContexts: ['H1'], sideContextsInFlight: ['H1'], _sideContextTurnOutput: false })
  const quietError = make()
  assert.equal(L.applySideContextTerminal(quietError, { kind: 'error' }, { turnActive: false, hadOutput: false }), 'keep-pending')
  assert.deepEqual(quietError.pendingSideContexts, ['H1'])
  assert.deepEqual(quietError.sideContextsInFlight, [])

  const outputError = make()
  assert.equal(L.applySideContextTerminal(outputError, { kind: 'error' }, { turnActive: false, hadOutput: true }), 'acknowledge')
  assert.deepEqual(outputError.pendingSideContexts, [])

  const quietFailed = make()
  assert.equal(L.applySideContextTerminal(quietFailed, { kind: 'result', subtype: 'error_during_execution' }, { turnActive: false, hadOutput: false }), 'keep-pending')
  assert.deepEqual(quietFailed.pendingSideContexts, ['H1'])

  const outputFailed = make()
  assert.equal(L.applySideContextTerminal(outputFailed, { kind: 'result', subtype: 'error_during_execution' }, { turnActive: false, hadOutput: true }), 'acknowledge')
  assert.deepEqual(outputFailed.pendingSideContexts, [])

  const stopped = make()
  assert.equal(L.applySideContextTerminal(stopped, { kind: 'result', subtype: 'aborted' }, { turnActive: false, hadOutput: false, personStopped: true }), 'acknowledge')
  assert.deepEqual(stopped.pendingSideContexts, [])

  const abortedNoStop = make()
  assert.equal(L.applySideContextTerminal(abortedNoStop, { kind: 'result', subtype: 'aborted' }, { turnActive: false, hadOutput: false }), 'keep-pending')
  assert.deepEqual(abortedNoStop.pendingSideContexts, ['H1'])

  const stall = make()
  assert.equal(L.applySideContextTerminal(stall, { kind: 'error', recoverable: true }, { turnActive: true, hadOutput: false }), 'none')
  assert.deepEqual(stall.pendingSideContexts, ['H1'])
  assert.deepEqual(stall.sideContextsInFlight, ['H1'])
})

// ── Item 2b: refused person turn puts carried context back ──────────────────
test('a refused person turn restores carried handoffs, recap and checkpoint in order', () => {
  const carry = cut('      if (s.pendingRecap || s.pendingCheckpoint) s.profileHinted = false', '      const profileHint = await')
  const refuse = cut('    const accepted = s.session.sendTurn(sendText', '    else {\n      if (turnCid) {')
  const s = {
    pendingRecap: 'RECAP BLOCK', pendingCheckpoint: 'CHECKPOINT BLOCK', profileHinted: true,
    pendingSideContexts: ['H1', 'H2', 'H3'], sideContextsInFlight: ['H2'], sideContextsHold: false,
    session: { sendTurn: () => false },
  }
  const carried = []
  new Function('s', 'carried', 'takeCarriedSideContexts', 'finishJournalDispatch', 'syncStructuredTurn', 'releaseRejectedColdStart', 'hostAdmission', 'turnOptions', 'sendText', carry + refuse)(
    s, carried, L.takeCarriedSideContexts, () => {}, () => {}, () => {}, {}, {}, 'hi',
  )
  assert.deepEqual(carried, ['RECAP BLOCK', 'CHECKPOINT BLOCK', 'H1', 'H3'])
  assert.equal(s.pendingRecap, 'RECAP BLOCK')
  assert.equal(s.pendingCheckpoint, 'CHECKPOINT BLOCK')
  assert.deepEqual(s.pendingSideContexts, ['H1', 'H2', 'H3'], 'original order restored; in-flight H2 kept; no duplicates')
  assert.equal(s._carriedTurnContext, undefined)
})

test('carried turn context helper restores order without duplicating new arrivals', () => {
  const entry = {
    pendingRecap: 'R', pendingCheckpoint: 'C', pendingSideContexts: ['H1', 'H2', 'H3'], sideContextsInFlight: ['H2'], sideContextsHold: true,
  }
  const snapshot = L.captureCarriedTurnContext(entry)
  entry._carriedTurnContext = snapshot
  const split = L.takeCarriedSideContexts(entry.pendingSideContexts, entry.sideContextsInFlight)
  entry.pendingSideContexts = split.remaining
  entry.pendingRecap = null
  entry.pendingCheckpoint = null
  entry.pendingSideContexts = [...entry.pendingSideContexts, 'H4']
  assert.equal(L.restoreCarriedTurnContext(entry), true)
  assert.equal(entry.pendingRecap, 'R')
  assert.equal(entry.pendingCheckpoint, 'C')
  assert.deepEqual(entry.pendingSideContexts, ['H1', 'H2', 'H3', 'H4'])
  assert.equal(entry.sideContextsHold, true)
})

// ── Item 3: idle non-resumable main with a queued handoff ───────────────────
test('idle non-resumable main starts one combined turn with recap, checkpoint and handoff (no second recap turn)', async () => {
  const log = [{ kind: 'you', text: 'fix the cache' }, { kind: 'assistant', blocks: [{ type: 'text', text: 'Fixed it.' }] }, { kind: 'result', subtype: 'success' }]
  const recap = resolveIdleRestoreCarry({ resumable: false, interrupted: false, log })
  assert.ok(recap && recap.includes('CONTEXT RESTORED'))
  assert.equal(L.shouldScheduleSideContextsAtOpen({ pending: ['H1'], interrupted: false, pendingRecap: true, lazy: true, runtime: 'claude' }), true)
  assert.equal(L.shouldScheduleSideContextsAtOpen({ pending: ['H1'], interrupted: false, pendingRecap: true, lazy: false, runtime: 'codex' }), true)

  const entry = {
    id: 'main', log: [], pending: new Map(), pendingSideContexts: ['H1'], sideContextsInFlight: [],
    pendingRecap: recap, pendingCheckpoint: 'CHECKPOINT BODY', sideContextsHold: false, flush() {}, session: { turnActive: false },
  }
  const prompts = []
  const outcome = await L.runSideContextDispatch(entry, {
    ensureHostLane: async () => ({ ok: true }),
    dispatchTurn: (target, prompt) => { prompts.push(prompt); target.session.turnActive = true; return { accepted: true } },
    flush: () => {},
  })
  assert.equal(outcome.status, 'dispatched')
  assert.equal(prompts.length, 1)
  const prompt = prompts[0]
  assert.ok(prompt.startsWith(recap), 'recap comes first')
  assert.ok(prompt.indexOf('CHECKPOINT BODY') > prompt.indexOf(recap))
  assert.ok(prompt.indexOf(L.SIDE_MAIN_TURN_PROMPT) > prompt.indexOf('CHECKPOINT BODY'))
  assert.match(prompt, /H1/)
  assert.equal(entry.pendingRecap, null, 'recap cleared before sendTurn')
  assert.equal(entry.pendingCheckpoint, null, 'checkpoint cleared before sendTurn')
  // The runtime's init system event checks entry.pendingRecap; it is empty, so
  // the recap cannot be sent as a second message into the handoff turn.
  assert.equal(!!entry.pendingRecap, false)
  assert.equal(prompts.length, 1)
})

test('refused combined handoff turn restores recap and checkpoint and keeps the handoff queued', async () => {
  const entry = {
    id: 'main', log: [], pendingSideContexts: ['H1'], sideContextsInFlight: [],
    pendingRecap: 'RECAP', pendingCheckpoint: 'CHECKPOINT', sideContextsHold: false, flush() {},
  }
  const outcome = await L.runSideContextDispatch(entry, {
    ensureHostLane: async () => ({ ok: true }),
    dispatchTurn: () => ({ accepted: false, error: new Error('runtime refused') }),
    releaseRejected: () => {},
    flush: () => {},
  })
  assert.equal(outcome.status, 'refused')
  assert.equal(entry.pendingRecap, 'RECAP')
  assert.equal(entry.pendingCheckpoint, 'CHECKPOINT')
  assert.deepEqual(entry.pendingSideContexts, ['H1'])
  assert.deepEqual(entry.sideContextsInFlight, [])
})

// ── Item 4: Codex native compaction with a queued handoff ───────────────────
test('Codex compaction finisher starts the queued handoff once idle and combines a fallback recap', async () => {
  const entry = {
    id: 'main', runtime: 'codex', log: [], pendingSideContexts: ['H1'], sideContextsInFlight: [],
    pendingRecap: 'COMPACT RECAP', pendingCheckpoint: null, sideContextsHold: false, flush() {},
    session: { turnActive: true },
  }
  let scheduled = 0
  assert.equal(L.scheduleQueuedHandoffsAfterCompaction(entry, () => { scheduled += 1 }), false, 'still compacting/busy')
  assert.equal(scheduled, 0)
  entry.session.turnActive = false
  let prompt = ''
  const started = L.scheduleQueuedHandoffsAfterCompaction(entry, (target) => {
    scheduled += 1
    target._pendingStart = L.runSideContextDispatch(target, {
      isBusy: () => false,
      ensureHostLane: async () => ({ ok: true }),
      dispatchTurn: (_target, text) => { prompt = text; return { accepted: true } },
      flush: () => {},
    })
  })
  assert.equal(started, true)
  assert.equal(scheduled, 1)
  const outcome = await entry._pendingStart
  assert.equal(outcome.status, 'dispatched')
  assert.ok(prompt.startsWith('COMPACT RECAP'), 'fallback recap rides the same handoff turn')
  assert.match(prompt, /H1/)
  assert.equal(entry.pendingRecap, null)
})

test('bridge wires round 3 behavior: hold, keep-pending terminal, carry restore, compaction schedule', () => {
  assert.match(bridgeSource, /applySideContextTerminal\(entry, evt, \{/)
  assert.match(bridgeSource, /SIDE_CONTEXT_KEPT_MESSAGE/)
  assert.match(bridgeSource, /entry\.sideContextsHold = true/)
  assert.match(bridgeSource, /sideContextsHold: entry\.sideContextsHold === true/)
  assert.match(bridgeSource, /takeCarriedSideContexts\.captureTurnContext\(s\)/)
  assert.match(bridgeSource, /takeCarriedSideContexts\.restoreTurnContext\(s\)/)
  assert.match(bridgeSource, /scheduleQueuedHandoffsAfterCompaction\(entry, schedulePendingSideContexts\)/)
  assert.match(bridgeSource, /runtime: entry\.runtime,\s*held: entry\.sideContextsHold === true/)
})
