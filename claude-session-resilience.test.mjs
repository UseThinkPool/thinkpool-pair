/*
 * Claude-session integration contract for the injected same-target controller.
 * This drives the real session lifecycle with a module-mocked SDK transport.
 */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'

const queryCalls = []
const submittedPrompts = []
let behaviors = []

function fakeQuery({ prompt, options }) {
  const index = queryCalls.length
  queryCalls.push({ index, model: options?.model ?? null, resume: options?.resume ?? null })
  const behavior = behaviors[index] || {}
  async function* gen() {
    if (behavior.turnMessages) {
      let turn = 0
      for await (const input of prompt) {
        submittedPrompts.push(input)
        const messages = await behavior.turnMessages[turn++]
        for (const message of (messages || [])) yield message
      }
      return
    }
    // A query is only a transport submission once it receives the queued user
    // prompt. Capture the exact block array so replay cannot be merely similar.
    for await (const input of prompt) {
      submittedPrompts.push(input)
      break
    }
    for (const message of (behavior.messages || [])) yield message
    if (behavior.error) throw behavior.error
  }
  const iterator = gen()
  return {
    [Symbol.asyncIterator]() { return iterator },
    async return() {
      try { await iterator.return?.() } catch { /* noop */ }
      if (behavior.dispose) await behavior.dispose
      return { done: true }
    },
    async getContextUsage() { return null },
    async supportedModels() { return [] },
    async setModel() { /* noop */ },
    async setPermissionMode() { /* noop */ },
    async interrupt() { /* noop */ },
  }
}

mock.module('@anthropic-ai/claude-agent-sdk', { namedExports: { query: fakeQuery } })
const { startClaudeSession } = await import('./claude-session.mjs')
const { createMemoryCircuit } = await import('./provider-resilience.mjs')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await sleep(10)
  }
  return predicate()
}

const providers = [{ id: 'custom', name: 'Custom Claude', model: 'custom-model' }]
const policy = {
  v: 1, enabled: true, timeoutMs: 90000, maxAttempts: 2,
  retryOn: ['timeout', 'network', 'rate_limit'],
  circuit: { failureThreshold: 4, windowMs: 60000, cooldownMs: 30000 }, fallback: [],
}

function resilience(capGate = async () => true, onRecord, extras = {}) {
  return {
    policy, providers, providerId: 'custom', model: 'custom-model', requestedModel: 'custom-model',
    bridgeHostId: 'test-bridge', circuit: createMemoryCircuit(), capGate, onRecord,
    ...extras,
  }
}

function reset(nextBehaviors) {
  queryCalls.length = 0
  submittedPrompts.length = 0
  behaviors = nextBehaviors
}

test('Claude parking stops the resident query and resumes the same durable session on follow-up', async () => {
  reset([
    { messages: [{ type: 'result', subtype: 'success', session_id: 'claude-park-session', usage: {} }] },
    { messages: [{ type: 'result', subtype: 'success', session_id: 'claude-park-session', usage: {} }] },
  ])
  const events = []
  const session = startClaudeSession({
    model: 'custom-model', suggest: false, onEvent: (event) => events.push(event),
    resilience: resilience(),
  })
  try {
    session.sendTurn('first worker turn')
    assert.equal(await waitFor(() => events.filter((event) => event.kind === 'result').length === 1), true)
    assert.equal(await session.park(), true)
    assert.equal(session.started, false)
    assert.equal(session.sessionId, 'claude-park-session')

    assert.notEqual(session.sendTurn('follow-up worker turn'), false)
    assert.equal(await waitFor(() => events.filter((event) => event.kind === 'result').length === 2), true)
    assert.equal(queryCalls.length, 2)
    assert.equal(queryCalls[1].resume, 'claude-park-session')
  } finally { session.end() }
})

test('resilient custom turn retries one transient transport failure with the exact prompt', async () => {
  reset([
    { error: Object.assign(new Error('429 SENTINEL_RAW_ERROR https://sentinel.invalid/key=SENTINEL_KEY'), { status: 429 }) },
    { messages: [{ type: 'result', subtype: 'success', usage: {} }] },
  ])
  const events = []
  const session = startClaudeSession({ model: 'custom-model', suggest: false, onEvent: (event) => events.push(event), resilience: resilience() })
  try {
    session.sendTurn('SENTINEL_PROMPT exact replay')
    assert.equal(await waitFor(() => queryCalls.length === 2), true, 'one retry created exactly two transport queries')
    assert.equal(submittedPrompts.length, 2, 'the prompt reached each admitted transport')
    assert.deepEqual(submittedPrompts[1], submittedPrompts[0], 'retry replays the exact accepted prompt blocks')
    assert.equal(queryCalls.length <= 2, true, 'same-target transport count is capped at two')
    assert.match(events.find((event) => event.kind === 'note')?.text || '', /retrying once before output \(attempt 2 of 2\)/)
    const serialized = JSON.stringify(events)
    assert.doesNotMatch(serialized, /SENTINEL_(?:RAW_ERROR|KEY|PROMPT)|sentinel\.invalid/i, 'room events never expose provider error details, URL, key, or prompt')
  } finally { session.end() }
})

test('visible assistant output permanently prevents a transient replay', async () => {
  reset([{
    messages: [{ type: 'assistant', message: { content: [{ type: 'text', text: 'partial response' }] } }],
    error: Object.assign(new Error('socket hang up SENTINEL_RAW_ERROR'), { code: 'ECONNRESET' }),
  }])
  const events = []
  const session = startClaudeSession({ model: 'custom-model', suggest: false, onEvent: (event) => events.push(event), resilience: resilience() })
  try {
    session.sendTurn('do not replay partial')
    await waitFor(() => queryCalls.length === 1)
    await sleep(80)
    assert.equal(queryCalls.length, 1, 'no retry occurs after assistant output')
    assert.match(events.find((event) => event.kind === 'error')?.message || '', /Nothing else was sent/)
  } finally { session.end() }
})

test('cap refusal blocks the retry before a second transport submission', async () => {
  let capCalls = 0
  reset([{ error: Object.assign(new Error('timeout SENTINEL_RAW_ERROR'), { code: 'ETIMEDOUT' }) }])
  const events = []
  const session = startClaudeSession({
    model: 'custom-model', suggest: false, onEvent: (event) => events.push(event),
    resilience: resilience(async () => (++capCalls === 1)),
  })
  try {
    session.sendTurn('cap-restricted request')
    await waitFor(() => capCalls === 2)
    await sleep(60)
    assert.equal(queryCalls.length, 1, 'the rejected second admission made no transport call')
    assert.equal(capCalls, 2, 'both first submission and retry were preflighted')
    assert.equal(events.filter((event) => event.kind === 'note').length, 1, 'only the safe cap note is emitted')
    assert.match(events.find((event) => event.kind === 'note')?.text || '', /cap/i)
    assert.match(events.find((event) => event.kind === 'error')?.message || '', /Nothing else was sent/)
  } finally { session.end() }
})

test('Stop during pending initial admission never submits the aborted prompt', async () => {
  let resolveAdmission
  const admission = new Promise((resolve) => { resolveAdmission = resolve })
  reset([{ messages: [{ type: 'result', subtype: 'success', usage: {} }] }])
  const events = []
  const session = startClaudeSession({
    model: 'custom-model', suggest: false, onEvent: (event) => events.push(event),
    resilience: resilience(() => admission),
  })
  try {
    session.sendTurn('must remain local after Stop')
    const stopping = session.abort()
    assert.equal(session.sendTurn('must wait for the Stop barrier'), false)
    await stopping
    resolveAdmission(true)
    await sleep(80)
    assert.equal(queryCalls.length, 0, 'an admitted-but-aborted turn never creates a transport query')
    assert.equal(submittedPrompts.length, 0, 'the aborted prompt never reaches the provider')
    assert.doesNotMatch(JSON.stringify(submittedPrompts), /must wait for the Stop barrier/)
    assert.equal(events.filter((event) => event.kind === 'result' && event.subtype === 'aborted').length, 1)
  } finally { session.end() }
})

test('Stop during failed-query disposal cancels the pending retry submission', async () => {
  let releaseDisposal
  const dispose = new Promise((resolve) => { releaseDisposal = resolve })
  reset([
    { error: Object.assign(new Error('socket failed'), { code: 'ECONNRESET' }), dispose },
    { messages: [{ type: 'result', subtype: 'success', usage: {} }] },
  ])
  const events = []
  const session = startClaudeSession({
    model: 'custom-model', suggest: false, onEvent: (event) => events.push(event),
    resilience: resilience(),
  })
  try {
    session.sendTurn('cancel while the failed query disposes')
    assert.equal(await waitFor(() => submittedPrompts.length === 1), true)
    const stopping = session.abort()
    assert.equal(session.sendTurn('must wait for Stop disposal'), false)
    releaseDisposal()
    await stopping
    await sleep(80)
    assert.equal(queryCalls.length, 1, 'Stop prevents creation of the retry transport')
    assert.equal(submittedPrompts.length, 1, 'the prompt reaches only the failed first transport')
    assert.doesNotMatch(JSON.stringify(submittedPrompts), /must wait for Stop disposal/)
    assert.equal(events.filter((event) => event.kind === 'result' && event.subtype === 'aborted').length, 1)
    session.sendTurn('a later human turn remains recoverable')
    assert.equal(await waitFor(() => queryCalls.length === 2 && submittedPrompts.length === 2), true)
    assert.match(JSON.stringify(submittedPrompts[1]), /later human turn/)
  } finally {
    releaseDisposal()
    session.end()
  }
})

test('a new human turn is rejected rather than lost while retry disposal is pending', async () => {
  let releaseDisposal
  const dispose = new Promise((resolve) => { releaseDisposal = resolve })
  reset([
    { error: Object.assign(new Error('socket failed'), { code: 'ECONNRESET' }), dispose },
    { messages: [{ type: 'result', subtype: 'success', usage: {} }] },
  ])
  const session = startClaudeSession({
    model: 'custom-model', suggest: false, onEvent: () => {},
    resilience: resilience(),
  })
  try {
    session.sendTurn('first turn enters retry disposal')
    assert.equal(await waitFor(() => submittedPrompts.length === 1), true)
    assert.equal(session.sendTurn('must be explicitly rejected'), false)
    assert.equal(submittedPrompts.length, 1, 'the rejected turn is never buffered into an unread stream')
    releaseDisposal()
    assert.equal(await waitFor(() => queryCalls.length === 2 && submittedPrompts.length === 2), true)
    assert.match(JSON.stringify(submittedPrompts[1]), /first turn enters retry disposal/)
    assert.doesNotMatch(JSON.stringify(submittedPrompts), /must be explicitly rejected/)
  } finally {
    releaseDisposal()
    session.end()
  }
})

test('duplicate terminal error results schedule only one retry transport', async () => {
  const errorResult = { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['socket failed'], code: 'ECONNRESET' }
  reset([
    { messages: [errorResult, errorResult] },
    { messages: [{ type: 'result', subtype: 'success', usage: {} }] },
  ])
  const session = startClaudeSession({
    model: 'custom-model', suggest: false, onEvent: () => {},
    resilience: resilience(),
  })
  try {
    session.sendTurn('one retry only')
    assert.equal(await waitFor(() => submittedPrompts.length === 2), true)
    await sleep(60)
    assert.equal(queryCalls.length, 2, 'duplicate terminal errors cannot schedule a third query')
    assert.equal(submittedPrompts.length, 2, 'the prompt reaches only the initial and one retry transport')
  } finally { session.end() }
})

test('a late abort echo cannot clear the next accepted turn', async () => {
  let resolveStoppedTurn
  let resolveNextTurn
  const stoppedTurn = new Promise((resolve) => { resolveStoppedTurn = resolve })
  const nextTurn = new Promise((resolve) => { resolveNextTurn = resolve })
  reset([{ turnMessages: [stoppedTurn, nextTurn] }])
  const events = []
  const session = startClaudeSession({
    model: 'custom-model', suggest: false, onEvent: (event) => events.push(event),
    resilience: resilience(),
  })
  try {
    session.sendTurn('stop this turn')
    assert.equal(await waitFor(() => submittedPrompts.length === 1), true)
    await session.abort()
    assert.notEqual(session.sendTurn('next accepted turn'), false)
    resolveStoppedTurn([{ type: 'result', subtype: 'aborted' }])
    assert.equal(await waitFor(() => submittedPrompts.length === 2), true)
    assert.equal(session.turnActive, true, 'the stopped revision cannot clear the next turn busy edge')
    resolveNextTurn([{ type: 'result', subtype: 'success', usage: {} }])
    assert.equal(await waitFor(() => session.turnActive === false), true)
    assert.equal(events.filter((event) => event.kind === 'result' && event.subtype === 'aborted').length, 1)
  } finally {
    resolveStoppedTurn([])
    resolveNextTurn([])
    session.end()
  }
})

test('a late is_error abort echo cannot fail or retry the next accepted turn', async () => {
  let resolveStoppedTurn
  let resolveNextTurn
  const stoppedTurn = new Promise((resolve) => { resolveStoppedTurn = resolve })
  const nextTurn = new Promise((resolve) => { resolveNextTurn = resolve })
  reset([{ turnMessages: [stoppedTurn, nextTurn] }])
  const events = []
  const session = startClaudeSession({
    model: 'custom-model', suggest: false, onEvent: (event) => events.push(event),
    resilience: resilience(),
  })
  try {
    session.sendTurn('stop before the teardown error')
    assert.equal(await waitFor(() => submittedPrompts.length === 1), true)
    await session.abort()
    assert.notEqual(session.sendTurn('next turn must keep its controller'), false)
    resolveStoppedTurn([{
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['late interrupt teardown'],
      code: 'ECONNRESET',
    }])
    assert.equal(await waitFor(() => submittedPrompts.length === 2), true)
    assert.equal(session.turnActive, true, 'the teardown error cannot clear the next turn busy edge')
    await sleep(60)
    assert.equal(queryCalls.length, 1, 'the teardown error cannot schedule a resilience retry')
    assert.equal(events.some((event) => event.kind === 'error'), false, 'the teardown error remains private')
    resolveNextTurn([{ type: 'result', subtype: 'success', usage: {} }])
    assert.equal(await waitFor(() => session.turnActive === false), true)
    assert.equal(events.filter((event) => event.kind === 'result' && event.subtype === 'aborted').length, 1)
  } finally {
    resolveStoppedTurn([])
    resolveNextTurn([])
    session.end()
  }
})

test('repeated no-output deadlines consume one shared retry budget and never start a third query', async () => {
  reset([
    {},
    {},
  ])
  let deadline = null
  const events = []
  const session = startClaudeSession({
    model: 'custom-model',
    suggest: false,
    onEvent: (event) => events.push(event),
    resilience: resilience(async () => true, null, {
      setTimer(fn) { deadline = fn; return 1 },
      clearTimer() { deadline = null },
    }),
  })
  try {
    session.sendTurn('deadline retry')
    assert.equal(await waitFor(() => queryCalls.length === 1 && typeof deadline === 'function'), true)
    deadline()
    assert.equal(await waitFor(() => queryCalls.length === 2 && typeof deadline === 'function'), true)
    deadline()
    assert.equal(await waitFor(() => events.some((event) => event.kind === 'error')), true)
    assert.equal(queryCalls.length, 2)
    assert.match(events.find((event) => event.kind === 'note')?.text || '', /timeout|retrying once/i)
    assert.match(events.find((event) => event.kind === 'error')?.message || '', /Nothing else was sent/)
  } finally { session.end() }
})

test('rate_limit_event invokes onRateLimitSnapshot with the raw info and timestamp', async () => {
  reset([{
    messages: [
      {
        type: 'rate_limit_event',
        rate_limit_info: {
          status: 'allowed', rateLimitType: 'five_hour', utilization: 0.42,
          resetsAt: 1_700_003_600, unifiedWindows: { five_hour: { utilization: 0.42, resetsAt: 1_700_003_600 } },
        },
      },
      { type: 'result', subtype: 'success', session_id: 'claude-rl-session', usage: {} },
    ],
  }])
  const events = []
  const snapshots = []
  const session = startClaudeSession({
    model: 'custom-model', suggest: false,
    onEvent: (event) => events.push(event),
    onRateLimitSnapshot: (snapshot) => snapshots.push(snapshot),
    resilience: resilience(),
  })
  try {
    session.sendTurn('rate limit snapshot turn')
    assert.equal(await waitFor(() => events.some((event) => event.kind === 'result')), true)
    assert.equal(snapshots.length, 1)
    assert.equal(snapshots[0].unifiedWindows.five_hour.utilization, 0.42)
    assert.equal(typeof snapshots[0].at, 'number')
  } finally { session.end() }
})
