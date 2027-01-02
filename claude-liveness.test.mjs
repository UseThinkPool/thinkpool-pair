/*
 * The Claude session's liveness clock feeds both the stall watchdog and the room
 * roster (laneStatusOf). Each signal below is real progress that produces no
 * visible room event, so without it a healthy lane is labelled stalled.
 */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'

let push = null
function fakeQuery() {
  const queue = []
  let wake = null
  push = (m) => { queue.push(m); wake?.() }
  async function* gen() {
    while (true) {
      while (queue.length) yield queue.shift()
      await new Promise((resolve) => { wake = resolve })
    }
  }
  const iterator = gen()
  return {
    [Symbol.asyncIterator]() { return iterator },
    async getContextUsage() { return null },
    async supportedModels() { return [] },
    async setModel() { /* noop */ },
    async setPermissionMode() { /* noop */ },
    async interrupt() { /* noop */ },
  }
}
mock.module('@anthropic-ai/claude-agent-sdk', { namedExports: { query: fakeQuery } })
const { startClaudeSession } = await import('./claude-session.mjs')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('silent progress moves the liveness clock; a bare ping does not', async () => {
  const events = []
  const s = startClaudeSession({ model: 'claude-test', suggest: false, onEvent: (e) => events.push(e) })
  try {
    s.sendTurn('work')
    for (let i = 0; i < 100 && !push; i++) await sleep(10)
    const stream = (event) => ({ type: 'stream_event', event, parent_tool_use_id: null })
    push(stream({ type: 'message_start', message: { id: 'm1', usage: { output_tokens: 5 } } }))
    await sleep(30)
    const moved = async (message) => {
      const at = s.lastLivenessAt, shown = events.length
      await sleep(15)
      push(message)
      await sleep(30)
      assert.equal(events.length, shown, `${JSON.stringify(message).slice(0, 70)} shows nothing in the room`)
      return s.lastLivenessAt > at
    }
    assert.equal(await moved({ type: 'tool_progress', tool_use_id: 't', tool_name: 'Bash', elapsed_time_seconds: 30 }), true, 'tool heartbeat')
    assert.equal(await moved({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: 40, estimated_tokens_delta: 40 }), true, 'mid-turn thinking')
    assert.equal(await moved(stream({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"a' } })), true, 'streaming tool input')
    assert.equal(await moved(stream({ type: 'ping' })), false, 'ping')
  } finally { s.end() }
})
