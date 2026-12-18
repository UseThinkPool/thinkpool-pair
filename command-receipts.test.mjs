import test from 'node:test'
import assert from 'node:assert/strict'
import { startCodexSession } from './codex-session.mjs'
import { acceptDurableCommand, beginCommandDispatch, completeCommand, recoverableCommands, takeCommandResult } from './durable-command-journal.mjs'

const tick = () => new Promise(resolve => setImmediate(resolve))
async function waitFor(check) {
  const start = Date.now()
  while (!check()) { if (Date.now() - start > 2000) throw new Error('fixture did not settle'); await tick() }
}

test('one completed Codex turn settles its initial request and every accepted steer, including a late acknowledgement', async () => {
  const entry = { flush: () => true }
  const events = []
  let finish, acceptLate
  let steering = 0
  const session = startCodexSession({
    cwd: process.cwd(),
    appServerGate: () => ({ enabled: true }),
    appServerFactory: () => ({
      alive: true, start: async () => {}, startThread: async () => 'receipt-thread',
      startTurn: async () => 'receipt-turn',
      waitForTurn: () => new Promise(resolve => { finish = resolve }),
      steer: async () => { steering++; if (steering === 2) await new Promise(resolve => { acceptLate = resolve }); return { turnId: 'receipt-turn' } },
      end() {},
    }),
    onCommandComplete: cid => completeCommand(entry, cid),
    onEvent: event => {
      events.push(event)
      if (event.kind === 'result') {
        const cids = Array.isArray(event.commandCids) ? event.commandCids : [takeCommandResult(entry)]
        for (const cid of cids) completeCommand(entry, cid)
      }
    },
  })
  const send = (cid) => { acceptDurableCommand(entry, { cid, text: cid }); beginCommandDispatch(entry, cid); session.sendTurn(cid, { commandCid: cid }) }
  try {
    send('original')
    await waitFor(() => finish)
    send('followup-one'); send('followup-two')
    await waitFor(() => acceptLate)
    finish({ turn: { id: 'receipt-turn', status: 'completed' } })
    await waitFor(() => events.some(e => e.kind === 'result'))
    acceptLate()
    await tick(); await tick()
    assert.deepEqual(recoverableCommands(entry), [], 'successful steers must not become restart warnings')
    assert.deepEqual(events.find(e => e.kind === 'result').commandCids, ['original', 'followup-one'])
  } finally { session.end() }
})

for (const delivery of ['rejected', 'uncertain']) {
  test(`${delivery} steer never consumes a later independent command's result`, async () => {
    const results = [], completions = [], prompts = []
    let steerCalled = false
    const session = startCodexSession({
      cwd: process.cwd(), appServerGate: () => ({ enabled: true }),
      appServerFactory: () => ({
        alive: true, start: async () => {}, startThread: async () => 'thread',
        startTurn: async ({ input }) => { prompts.push(input); return `turn-${prompts.length}` },
        waitForTurn: () => new Promise(resolve => completions.push(resolve)),
        steer: async () => { steerCalled = true; throw Object.assign(new Error('test steer failure'), { delivery }) },
        end() {},
      }),
      onEvent: event => { if (event.kind === 'result') results.push(event) },
    })
    try {
      session.sendTurn('original', { commandCid: 'one' })
      await waitFor(() => completions.length === 1)
      session.sendTurn('follow-up', { commandCid: 'two' })
      await waitFor(() => steerCalled)
      await tick()
      completions[0]({ turn: { id: 'turn-1', status: 'completed' } })
      await waitFor(() => results.length === 1)
      assert.deepEqual(results[0].commandCids, ['one'])
      if (delivery === 'rejected') {
        await waitFor(() => completions.length === 2)
        completions[1]({ turn: { id: 'turn-2', status: 'completed' } })
        await waitFor(() => results.length === 2)
        assert.deepEqual(results[1].commandCids, ['two'], 'explicitly rejected steer runs as its own queued turn')
      } else {
        await tick()
        assert.equal(prompts.length, 1, 'unknown delivery is never replayed')
        session.sendTurn('independent', { commandCid: 'three' })
        await waitFor(() => completions.length === 2)
        completions[1]({ turn: { id: 'turn-2', status: 'completed' } })
        await waitFor(() => results.length === 2)
        assert.deepEqual(results[1].commandCids, ['three'], 'uncertain earlier request must remain unresolved')
      }
    } finally { session.end() }
  })
}

test('an internal Codex turn emits no human command receipt and Stop before bootstrap settles only cancelled input', async () => {
  const results = []
  const session = startCodexSession({
    cwd: process.cwd(), appServerGate: () => ({ enabled: true }),
    appServerFactory: () => ({ alive: true, start: async () => {}, startThread: async () => 'thread', startTurn: async () => 'turn', waitForTurn: async () => ({ turn: { id: 'turn', status: 'completed' } }), end() {} }),
    onEvent: event => { if (event.kind === 'result') results.push(event) },
  })
  try {
    session.sendTurn('internal continuation')
    await waitFor(() => results.length === 1)
    assert.deepEqual(results[0].commandCids, [])
    await tick()
    session.sendTurn('cancel before pump', { commandCid: 'cancelled' })
    await session.abort()
    assert.deepEqual(results.at(-1).commandCids, ['cancelled'])
  } finally { session.end() }
})

test('a delayed steer acknowledgement settles its captured turn while a different turn is active', async () => {
  const results = [], completions = [], settled = []
  let turnNumber = 0, acceptSteer
  const session = startCodexSession({
    cwd: process.cwd(), appServerGate: () => ({ enabled: true }),
    appServerFactory: () => ({
      alive: true, start: async () => {}, startThread: async () => 'thread',
      startTurn: async () => `turn-${++turnNumber}`,
      waitForTurn: () => new Promise(resolve => completions.push(resolve)),
      steer: async () => { await new Promise(resolve => { acceptSteer = resolve }); return { turnId: 'turn-1' } },
      end() {},
    }),
    onCommandComplete: cid => settled.push(cid),
    onEvent: event => { if (event.kind === 'result') results.push(event) },
  })
  try {
    session.sendTurn('original', { commandCid: 'one' })
    await waitFor(() => completions.length === 1)
    session.sendTurn('steered follow-up', { commandCid: 'two' })
    await waitFor(() => acceptSteer)
    completions[0]({ turn: { id: 'turn-1', status: 'completed' } })
    await waitFor(() => results.length === 1)
    session.sendTurn('independent', { commandCid: 'three' })
    await waitFor(() => completions.length === 2)
    acceptSteer()
    await waitFor(() => settled.length === 1)
    assert.deepEqual(settled, ['two'])
    assert.equal(session.turnActive, true)
    completions[1]({ turn: { id: 'turn-2', status: 'completed' } })
    await waitFor(() => results.length === 2)
    assert.deepEqual(results.map(event => event.commandCids), [['one'], ['three']])
  } finally { session.end() }
})
