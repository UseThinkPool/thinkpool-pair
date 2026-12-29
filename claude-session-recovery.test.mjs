/*
 * Two ways a Claude lane used to look broken (audit 2026-12-29):
 *   - the agent process died and every later message was refused until the bridge restarted;
 *   - messages steered into a running turn were never marked done, so each bridge restart
 *     warned "A turn may have reached the agent before restart" about finished work.
 */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { acceptDurableCommand, beginCommandDispatch, completeCommand, recoverableCommands, settleAnsweredCommands, transitionCommand } from './durable-command-journal.mjs'

let onInput = async function* () {}
let starts = 0
function fakeQuery ({ prompt }) {
  starts++
  async function* gen () {
    let n = 0
    for await (const input of prompt) {
      try { yield* onInput(input, n++) } catch (e) { if (e.silent) return; throw e }   // silent = clean process exit
    }
  }
  const iterator = gen()
  return {
    [Symbol.asyncIterator] () { return iterator },
    async return () { return { done: true } },
    async getContextUsage () { return null },
    async supportedModels () { return [] },
    async setPermissionMode () {},
    async interrupt () {},
  }
}
mock.module('@anthropic-ai/claude-agent-sdk', { namedExports: { query: fakeQuery } })
const { startClaudeSession } = await import('./claude-session.mjs')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function until (predicate, what) {
  const t0 = Date.now()
  while (!predicate()) { if (Date.now() - t0 > 3000) throw new Error(`timed out: ${what}`); await sleep(5) }
}
const prose = (text) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
const result = { type: 'result', subtype: 'success', num_turns: 1, usage: {}, result: 'ok' }

function open () {
  const events = []
  const entry = { flush: () => true }
  const session = startClaudeSession({
    model: 'claude-test', suggest: false,
    onEvent: (e) => {
      events.push(e)
      if (e.kind === 'result') for (const cid of e.commandCids) completeCommand(entry, cid)
    },
  })
  const send = (cid) => {
    acceptDurableCommand(entry, { cid, text: cid })
    beginCommandDispatch(entry, cid)
    const ok = session.sendTurn(cid, { commandCid: cid }) !== false
    if (ok) transitionCommand(entry, cid, 'dispatched')
    return ok
  }
  const results = () => events.filter((e) => e.kind === 'result')
  return { session, events, entry, send, results }
}

test('one result settles the prompt and every message steered into that turn', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  onInput = async function* (_input, n) {
    if (n === 0) { yield prose('working'); await gate; yield prose('covering all three'); yield result }
  }
  const { session, events, entry, send, results } = open()
  try {
    send('first')
    await until(() => events.some((e) => e.kind === 'assistant'), 'first output')
    await sleep(5); send('second'); send('third')
    await sleep(5); release()
    await until(() => results().length === 1, 'result')
    assert.deepEqual(results()[0].commandCids, ['first', 'second', 'third'])
    assert.deepEqual(recoverableCommands(entry), [], 'finished work must not warn after a restart')
  } finally { session.end() }
})

test('a message that lands after the last output stays open until its own turn finishes', async () => {
  let release, release2
  const gate = new Promise((resolve) => { release = resolve })
  const gate2 = new Promise((resolve) => { release2 = resolve })
  onInput = async function* (_input, n) {
    if (n === 0) { yield prose('final answer'); await gate; yield result }
    else { yield prose('on it'); await gate2; yield result }
  }
  const { session, events, entry, send, results } = open()
  try {
    send('first')
    await until(() => events.some((e) => e.kind === 'assistant'), 'first output')
    await sleep(5); send('late'); await sleep(5); release()
    await until(() => results().length === 1, 'first result')
    assert.deepEqual(results()[0].commandCids, ['first'])
    assert.equal(entry.commandJournal.find((r) => r.cid === 'late').state, 'dispatched', 'still running, so a restart must warn')
    release2()
    await until(() => results().length === 2, 'second result')
    assert.deepEqual(results()[1].commandCids, ['late'])
  } finally { session.end() }
})

for (const [name, death] of [
  ['exit code', new Error('Claude Code process exited with code 1')],
  ['signal', new Error('Claude Code process terminated by signal SIGKILL')],
  ['clean exit', Object.assign(new Error('ended'), { silent: true })],
]) {
  test(`a dead agent process (${name}) restarts on the next message`, async () => {
    let dead = false
    onInput = async function* () {
      if (!dead) { dead = true; yield prose('partial'); throw death }
      yield prose('back'); yield result
    }
    const { session, events, entry, send, results } = open()
    const before = starts
    try {
      assert.equal(send('one'), true)
      await until(() => events.some((e) => e.kind === 'note' && /Send another message/.test(e.text)), 'the lane says how to recover')
      assert.equal(session.turnActive, false)
      assert.equal(events.filter((e) => e.kind === 'error').length, 1)
      assert.equal(send('two'), true, 'the next message is accepted')
      await until(() => results().length === 1, 'the restarted agent answers')
      assert.equal(starts, before + 1)
      assert.deepEqual(recoverableCommands(entry), [])
    } finally { session.end() }
  })
}

test('an agent that dies on every message pauses instead of looping', async () => {
// eslint-disable-next-line require-yield -- dies before producing anything
  onInput = async function* () { throw new Error('Claude Code process exited with code 1') }
  const { session, events, send } = open()
  try {
    let accepted = 0
    for (let i = 0; i < 8; i++) {
      const deaths = events.filter((e) => e.kind === 'note').length
      if (!send(`m${i}`)) break
      accepted++
      await until(() => events.filter((e) => e.kind === 'note').length > deaths, 'death')
    }
    assert.equal(accepted, 4)
    assert.match(events.filter((e) => e.kind === 'note').at(-1).text, /Wait a minute/)
  } finally { session.end() }
})

test('restore settles messages the log shows were answered, and keeps the uncertain ones', () => {
  const rec = (cid, state = 'dispatched') => ({ cid, state, payload: { text: cid }, createdAt: 1 })
  const you = (cid) => ({ kind: 'you', cid, ts: 2 })
  const out = { kind: 'assistant', ts: 3 }, tool = { kind: 'tool_result', ts: 3 }, end = { kind: 'result', subtype: 'success', ts: 4 }
  const run = (records, log, runtime) => { settleAnsweredCommands(records, log, runtime); return records.map((r) => r.state) }

  assert.deepEqual(run([rec('a'), rec('b', 'recovery_required')], [you('a'), out, you('b'), tool, end, { kind: 'usage' }]), ['completed', 'completed'])
  assert.deepEqual(run([rec('a')], [you('a'), out]), ['dispatched'], 'stopped mid-turn')
  assert.deepEqual(run([rec('b')], [you('a'), out, you('b'), end]), ['dispatched'], 'nothing was produced after it')
  assert.deepEqual(run([rec('b')], [you('a'), out, end, you('b')]), ['dispatched'], 'sent after the last finished turn')
  assert.deepEqual(run([rec('a', 'received')], [you('a'), out, end]), ['received'], 'never handed to the agent')
  assert.deepEqual(run([rec('a')], [you('a'), out, end], 'hermes'), ['dispatched'], 'other runtimes queue differently')
})
