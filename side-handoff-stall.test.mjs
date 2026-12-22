// Real Claude session, module-mocked SDK, fake clock: second-stall giveup must
// close turnActive before emitting so a side handoff fails visibly and a main
// in-flight handoff stays queued. The normal first-stall retry still continues.
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import * as L from './side-lane.mjs'

process.env.TP_STALL_MS = '30000'
process.env.TP_FORCE_STOP_MS = '90000'

const ANSWER = '## Conclusion\nThe cache miss is fixed after the retry.\n\n## Evidence\n1. The retried query answered.'

function hungQuery({ prompt, options }) {
  const ac = options?.abortController
  let started = false
  const iterator = {
    async next() {
      if (!started) {
        started = true
        for await (const input of prompt) {
          void input
          await new Promise((_, reject) => {
            if (ac?.signal?.aborted) return reject(new Error('aborted'))
            ac?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        }
      }
      return { done: true, value: undefined }
    },
    async return() { return { done: true, value: undefined } },
  }
  return {
    [Symbol.asyncIterator]() { return iterator },
    async getContextUsage() { return null },
    async supportedModels() { return [] },
    async setModel() { /* noop */ },
    async setPermissionMode() { /* noop */ },
    async interrupt() { /* noop */ },
  }
}

function answeredQuery({ prompt }) {
  const iterator = (async function* () {
    for await (const input of prompt) {
      void input
      yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'msg-retry', content: [{ type: 'text', text: ANSWER }] } }
      yield {
        type: 'result', subtype: 'success', session_id: 'sess-stall', total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 1 }, num_turns: 1, duration_ms: 5,
        permission_denials: [], result: ANSWER,
      }
    }
  })()
  return {
    [Symbol.asyncIterator]() { return iterator },
    async return() { try { await iterator.return?.() } catch { /* noop */ } return { done: true } },
    async getContextUsage() { return null },
    async supportedModels() { return [] },
    async setModel() { /* noop */ },
    async setPermissionMode() { /* noop */ },
    async interrupt() { /* noop */ },
  }
}

let queryCount = 0
let scenario = () => 'hung'
function fakeQuery(args) {
  const mode = scenario(queryCount++)
  return mode === 'answer' ? answeredQuery(args) : hungQuery(args)
}

mock.module('@anthropic-ai/claude-agent-sdk', { namedExports: { query: fakeQuery } })
const { startClaudeSession } = await import('./claude-session.mjs')

const tick = async (n = 12) => { for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve)) }

function makeSideHarness() {
  const parent = { id: 'main', log: [], pendingSideContexts: [], sideContextsInFlight: [], flush() {} }
  const entry = {
    id: 'side', runtime: 'claude', log: [], pending: new Map(), sideTask: 'Why does the CI cache miss?',
    sideHandback: { parentId: 'main', by: 'Ada', afterSeq: 0, turnRev: 5, capture: L.startHandoffCapture() },
    flush() {}, _turnRev: 5,
  }
  const sessions = new Map([['main', parent], ['side', entry]])
  const errors = []
  const events = []
  const session = startClaudeSession({
    model: 'claude-test', suggest: false,
    onEvent: (raw) => {
      const evt = { turnRev: entry._turnRev, ...raw }
      events.push(evt)
      if (evt.kind === 'error') errors.push({ message: evt.message, recoverable: evt.recoverable, active: session.turnActive === true })
      if (entry.sideHandback && evt.turnRev === entry.sideHandback.turnRev) {
        entry.sideHandback.capture = L.handoffCaptureEvent(entry.sideHandback.capture, evt)
      }
      if (evt.kind !== 'result' && evt.kind !== 'error') return
      if (entry.sideHandback) {
        L.handleSideHandbackTurn({
          entry, id: 'side', evt, turnActive: session.turnActive === true,
          runtime: 'claude', log: entry.log, resultText: evt.resultText,
          sessions, sideName: 'Side · CI', sideTask: entry.sideTask,
          stampEvent: (event) => event,
          pushLog: (target, event) => target.log.push(event),
          bcast: () => {}, announce: () => {},
          dispatchPendingSideContexts: async () => ({ status: 'busy' }),
        })
      }
    },
  })
  entry.session = session
  return { parent, entry, sessions, session, errors, events }
}

test('Claude double stall ends a side handoff visibly and clears main in-flight handoff', { timeout: 20000 }, async () => {
  scenario = () => 'hung'
  queryCount = 0
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() })
  try {
    // Side lane preparing a handoff: first stall retries (still active), second gives up.
    const side = makeSideHarness()
    side.session.sendTurn('go')
    for (let i = 0; i < 80; i++) { mock.timers.tick(5000); await tick() }
    assert.equal(side.session.turnActive, false, 'side turn ended after giveup')
    assert.ok(side.errors.some((e) => /stalled/i.test(e.message) && e.active === true), 'retry error emitted while turnActive stayed true')
    assert.ok(side.errors.some((e) => /send again/i.test(e.message) && e.active === false), 'giveup error emitted after turnActive was cleared')
    assert.equal(side.entry.sideHandback, null, 'stuck Preparing request cleared')
    assert.ok(side.entry.log.some((e) => e.kind === 'control' && /Couldn’t prepare a handoff/.test(e.text)), 'failure line shown')
    side.session.end()

    // Main working on H1: the same giveup clears in-flight but keeps H1 queued.
    const mainEntry = {
      id: 'main', runtime: 'claude', log: [], pending: new Map(), sideTask: '',
      pendingSideContexts: ['H1'], sideContextsInFlight: ['H1'], sideContextsHold: false,
      flush() {}, _turnRev: 5,
    }
    const mainErrors = []
    const mainSession = startClaudeSession({
      model: 'claude-test', suggest: false,
      onEvent: (raw) => {
        const evt = { turnRev: mainEntry._turnRev, ...raw }
        if (evt.kind === 'error') mainErrors.push({ message: evt.message, active: mainSession.turnActive === true })
        if (mainEntry.sideContextsInFlight?.length && (evt.kind === 'assistant' || evt.kind === 'tool_result') && !evt.parentToolUseId) {
          mainEntry._sideContextTurnOutput = true
        }
        if (evt.kind !== 'result' && evt.kind !== 'error') return
        const action = L.applySideContextTerminal(mainEntry, evt, {
          turnActive: mainSession.turnActive === true,
          hadOutput: mainEntry._sideContextTurnOutput === true,
        })
        if (action === 'keep-pending') {
          mainEntry.sideContextsHold = true
          mainEntry.log.push({ kind: 'control', text: L.SIDE_CONTEXT_KEPT_MESSAGE })
        }
      },
    })
    mainEntry.session = mainSession
    mainSession.sendTurn('go')
    for (let i = 0; i < 80; i++) { mock.timers.tick(5000); await tick() }
    assert.equal(mainSession.turnActive, false)
    assert.ok(mainErrors.some((e) => /send again/i.test(e.message) && e.active === false), 'main giveup emitted after clearing turnActive')
    assert.deepEqual(mainEntry.pendingSideContexts, ['H1'], 'handoff stays queued for the next message')
    assert.deepEqual(mainEntry.sideContextsInFlight, [], 'in-flight record cleared')
    assert.equal(mainEntry.sideContextsHold, true)
    assert.ok(mainEntry.log.some((e) => e.text === L.SIDE_CONTEXT_KEPT_MESSAGE), 'main gets the still-queued line')
    assert.equal(L.sideContextLaneBusy(mainEntry, { laneBusy: (e) => e.session?.turnActive === true }), false, 'main no longer counts as busy')
    mainSession.end()
  } finally {
    mock.timers.reset()
  }
})

test('the normal first Claude stall retry still continues and delivers the handoff', { timeout: 20000 }, async () => {
  scenario = (index) => (index === 0 ? 'hung' : 'answer')
  queryCount = 0
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() })
  try {
    const h = makeSideHarness()
    h.session.sendTurn('go')
    for (let i = 0; i < 50; i++) { mock.timers.tick(5000); await tick() }
    assert.ok(h.errors.some((e) => /stalled/i.test(e.message) && e.active === true), 'first stall retry surfaced while active')
    assert.ok(!h.errors.some((e) => /send again/i.test(e.message)), 'no giveup on a normal retry that answers')
    assert.equal(h.entry.sideHandback, null, 'handoff resolved after the retry answered')
    assert.equal(h.parent.pendingSideContexts.length, 1, 'one handoff reached main')
    assert.equal(h.parent.log.filter((e) => e.kind === 'side-handback').length, 1)
    assert.equal(h.parent.log.find((e) => e.kind === 'side-handback').text, ANSWER)
    h.session.end()
  } finally {
    mock.timers.reset()
  }
})
