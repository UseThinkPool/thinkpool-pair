/*
 * SDK-initiated continuation turns (2026-12-18 room JHVJ2RYX, lane a1a66495).
 *
 * The Claude SDK can run model work that no sendTurn started:
 *   - a queued background-task notice settles as its own empty `result`
 *     (num_turns 0) BEFORE the person's queued message runs;
 *   - a finished background task wakes the agent after its turn's `result`.
 * The session used to keep turnActive=false through that work, so the bridge
 * announced the lane idle (no spinner, no Stop, no stall watchdog) and stamped
 * the work with the already-settled turn revision. The phone then rendered the
 * running tool as "no result". Each event records the session's turnActive at
 * emit time, the same getter bridge.mjs syncStructuredTurn reads per event.
 */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'

let script = []

function fakeQuery({ prompt }) {
  async function* gen() {
    for await (const _input of prompt) {
      for (const step of script) {
        if (typeof step === 'function') await step()
        else yield step
      }
      script = []
    }
  }
  const iterator = gen()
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

mock.module('@anthropic-ai/claude-agent-sdk', { namedExports: { query: fakeQuery } })
const { startClaudeSession, backgroundWorkCount } = await import('./claude-session.mjs')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await sleep(10)
  }
  return predicate()
}

const emptyResult = { type: 'result', subtype: 'success', num_turns: 0, duration_ms: 128, usage: {} }
const thinking = { type: 'system', subtype: 'thinking_tokens', estimated_tokens: 40, estimated_tokens_delta: 40 }
const prose = (text) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
const MODEL_WORK = new Set(['thinking_tokens', 'assistant', 'assistant_stream', 'tool_result', 'tool_use'])
const result = { type: 'result', subtype: 'success', num_turns: 2, duration_ms: 900, usage: {}, result: 'done' }

function open () {
  const events = []
  let session = null
  session = startClaudeSession({
    model: 'claude-test', suggest: false,
    onEvent: (event) => events.push({ ...event, active: session?.turnActive === true }),
  })
  return { session, events }
}

test('work after an empty queued-notice result is an active turn, not idle', async () => {
  script = [emptyResult, thinking, prose('working on your message'), result]
  const { session, events } = open()
  try {
    session.sendTurn('Ok?')
    assert.equal(await waitFor(() => events.filter((e) => e.kind === 'result').length === 2), true)
    const results = events.filter((e) => e.kind === 'result')
    const work = events.slice(events.indexOf(results[0]) + 1, events.indexOf(results[1])).filter((e) => MODEL_WORK.has(e.kind))
    assert.ok(work.length > 0, 'model work arrived between the two results')
    for (const e of work) assert.equal(e.active, true, `${e.kind} after the empty result must be emitted while the turn is active`)
    assert.equal(session.turnActive, false, 'the second result settles the continuation')
  } finally { session.end() }
})

test('a background-task wake after a settled turn opens an active turn', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  script = [prose('first answer'), result, () => gate, thinking, prose('the npm check finished'), result]
  const { session, events } = open()
  try {
    session.sendTurn('publish it')
    assert.equal(await waitFor(() => events.filter((e) => e.kind === 'result').length === 1), true)
    assert.equal(session.turnActive, false, 'idle between the turn and the wake')
    release()
    assert.equal(await waitFor(() => events.filter((e) => e.kind === 'result').length === 2), true)
    const results = events.filter((e) => e.kind === 'result')
    const wake = events.slice(events.indexOf(results[0]) + 1, events.indexOf(results[1])).filter((e) => MODEL_WORK.has(e.kind))
    assert.ok(wake.some((e) => e.kind === 'thinking_tokens'), 'wake thinking arrived')
    for (const e of wake) assert.equal(e.active, true, `${e.kind} in a self-started turn must be emitted while active`)
    assert.equal(session.turnActive, false)
  } finally { session.end() }
})

test('late output inside the Stop window does not resurrect a stopped turn', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  script = [prose('started'), () => gate, prose('late echo after Stop')]
  const { session, events } = open()
  try {
    session.sendTurn('long task')
    assert.equal(await waitFor(() => events.some((e) => e.kind === 'assistant' && /started/.test(JSON.stringify(e)))), true)
    await session.abort()
    assert.equal(session.turnActive, false)
    release()
    await sleep(60)
    assert.equal(session.turnActive, false, 'a stopped turn stays stopped')
  } finally { session.end() }
})

const tasksChanged = (tasks) => ({ type: 'system', subtype: 'background_tasks_changed', tasks })

test('background tasks are tracked from the SDK level signal; ambient watchers do not count', () => {
  assert.equal(backgroundWorkCount([{ task_id: 'a', task_type: 'local_bash' }]), 1)
  assert.equal(backgroundWorkCount([{ task_id: 'w', task_type: 'monitor', ambient: true }]), 0)
  assert.equal(backgroundWorkCount([]), 0)
  assert.equal(backgroundWorkCount(undefined), 0)
})

test('a lane with a live background task reports it and refuses to park', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  script = [
    prose('started a background check'),
    tasksChanged([{ task_id: 'b1', task_type: 'local_bash', description: 'sleep 40' }, { task_id: 'w1', task_type: 'monitor', description: 'watch', ambient: true }]),
    result,
    () => gate,
    tasksChanged([]),
  ]
  const { session, events } = open()
  try {
    session.sendTurn('run it in the background')
    assert.equal(await waitFor(() => events.some((e) => e.kind === 'result')), true)
    assert.equal(session.turnActive, false, 'the turn itself is over')
    assert.equal(session.backgroundTaskCount, 1, 'one live non-ambient task')
    assert.ok(session.backgroundSince > 0)
    assert.equal(await session.park(), false, 'parking would kill the background task')
    release()
    assert.equal(await waitFor(() => session.backgroundTaskCount === 0), true, 'level signal clears the set')
    assert.equal(session.backgroundSince, 0)
  } finally { session.end() }
})
