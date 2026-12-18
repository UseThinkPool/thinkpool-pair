import test from 'node:test'
import assert from 'node:assert/strict'
import { createLatestReplayPump, replayChunkRanges, replayViewerKey, requestedReplayIds } from './replay-transport.mjs'
import { chunkReplayEvents } from './event-id.mjs'

test('targeted replay selects only requested lanes and keeps the viewed lane first', () => {
  const entries = [['a', {}], ['b', {}], ['c', {}]]
  assert.deepEqual(requestedReplayIds(entries, ['c', 'a'], 'a').map(([id]) => id), ['a', 'c'])
  assert.deepEqual(requestedReplayIds(entries, undefined, 'b').map(([id]) => id), ['b', 'a', 'c'])
  assert.deepEqual(requestedReplayIds(entries, [], 'a'), [])
})

test('independent lane batches and browsers cannot cancel each other for the same person', async () => {
  let release
  const held = new Promise(resolve => { release = resolve })
  const sent = []
  const pump = createLatestReplayPump({
    send: async frame => { sent.push(frame); await held; return 'ok' },
    yieldTurn: async () => {},
  })
  const viewers = [
    replayViewerKey('Maks', 'desktop', ['a']),
    replayViewerKey('Maks', 'desktop', ['b']),
    replayViewerKey('Maks', 'mobile', ['a']),
  ]
  assert.equal(new Set(viewers).size, 3)
  assert.equal(replayViewerKey('Maks', 'desktop', ['b', 'a', 'a']), replayViewerKey('Maks', 'desktop', ['a', 'b']))
  for (const [i, viewer] of viewers.entries()) pump.enqueue(viewer, [`${i}-first`, `${i}-last`], null, `request-${i}`)
  await new Promise(resolve => setTimeout(resolve, 0))
  release()
  for (let i = 0; i < 30 && pump.stats().viewers; i++) await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(sent.sort(), ['0-first', '0-last', '1-first', '1-last', '2-first', '2-last'])
  assert.equal(pump.stats().viewers, 0)
})

test('replay chunk ranges retain only metadata while matching ordered bounded chunks', () => {
  const events = Array.from({ length: 20 }, (_, seq) => ({ seq, body: 'x'.repeat(20) }))
  const ranges = replayChunkRanges(events, { budget: 100, maxChunks: 3 })
  assert.deepEqual(ranges, [[14, 16], [16, 18], [18, 20]])
  assert.deepEqual(ranges.flatMap(([start, end]) => events.slice(start, end).map((event) => event.seq)), [14, 15, 16, 17, 18, 19])
  assert.deepEqual(ranges.map(([start, end]) => events.slice(start, end)), chunkReplayEvents(events, 100, 3))
})

test('a newer reconnect supersedes unsent frames without overlapping sends', async () => {
  const sent = []
  let release
  const firstSend = new Promise((resolve) => { release = resolve })
  let sends = 0
  const pump = createLatestReplayPump({
    send: async (frame) => {
      sent.push(frame)
      if (sends++ === 0) await firstSend
      return 'ok'
    },
    yieldTurn: async () => {},
  })
  pump.enqueue('viewer', ['old-1', 'old-2', 'old-3'])
  await new Promise((resolve) => setTimeout(resolve, 0))
  pump.enqueue('viewer', ['new-1', 'new-2'])
  release()
  for (let i = 0; i < 20 && pump.pending('viewer'); i++) await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(sent, ['old-1', 'new-1', 'new-2'])
})

test('caps fake viewer fanout before constructing concurrent replay sends', async () => {
  let sends = 0
  const pump = createLatestReplayPump({ send: async () => { sends++; return 'ok' }, yieldTurn: async () => {}, maxViewers: 2, maxConcurrent: 1 })
  assert.equal(pump.enqueue('a', [{ n: 1 }]).accepted, true)
  assert.equal(pump.enqueue('b', [{ n: 1 }]).accepted, true)
  assert.equal(pump.enqueue('c', [{ n: 1 }]).reason, 'viewer_limit')
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.ok(sends <= 2)
  assert.ok(pump.stats().active <= 1)
})

test('admits a known viewer but rejects a new viewer before replay frames are built', () => {
  let release
  const held = new Promise((resolve) => { release = resolve })
  const pump = createLatestReplayPump({ send: async () => held.then(() => 'ok'), maxViewers: 1 })
  assert.equal(pump.canAccept('first'), true)
  assert.equal(pump.enqueue('first', [{ id: 'held' }]).accepted, true)
  assert.equal(pump.canAccept('first'), true)
  assert.equal(pump.canAccept('second'), false)
  release()
})

test('large multi-lane lazy replay progresses without preconstructing its frames', async () => {
  const sent = []
  let constructed = 0
  function *frames () {
    for (let lane = 0; lane < 40; lane++) {
      constructed++
      yield { lane, body: 'x'.repeat(150_000) }
    }
  }
  const pump = createLatestReplayPump({ send: async (frame) => { sent.push(frame.lane); return 'ok' }, yieldTurn: async () => {} })
  assert.equal(pump.enqueue('viewer', frames).accepted, true)
  assert.equal(constructed, 0, 'source is not built at enqueue time')
  for (let i = 0; i < 100 && pump.pending('viewer'); i++) await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(constructed, 40)
  assert.equal(sent.length, 40)
  assert.ok(pump.stats().queuedBytes <= 4 * 1024 * 1024)
})

test('viewer limit stops a thousand rejected sources before construction and caps active sends', async () => {
  let constructed = 0
  let active = 0
  let peak = 0
  const pump = createLatestReplayPump({
    maxViewers: 32,
    maxConcurrent: 2,
    send: async () => { active++; peak = Math.max(peak, active); await new Promise((resolve) => setTimeout(resolve, 1)); active--; return 'ok' },
  })
  for (let i = 0; i < 1000; i++) {
    const viewer = `v:${i}`
    if (!pump.canAccept(viewer)) continue
    pump.enqueue(viewer, function * () { constructed++; yield { viewer, body: 'x'.repeat(1000) } })
  }
  for (let i = 0; i < 100 && pump.stats().viewers; i++) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(constructed, 32)
  assert.ok(peak <= 2)
  assert.equal(pump.stats().queuedBytes, 0)
})

test('thrown sends retry finitely and never reject the detached replay task', async () => {
  let errors = 0
  let attempts = 0
  const pump = createLatestReplayPump({
    maxRetries: 1,
    send: async () => { attempts++; throw new Error('offline') },
    yieldTurn: async () => {},
    onError: ({ reason }) => { errors++; assert.equal(reason, 'send_failed') },
  })
  pump.enqueue('viewer', [{ id: 'retry' }])
  for (let i = 0; i < 20 && pump.pending('viewer'); i++) await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(attempts, 2)
  assert.equal(errors, 1)
})

test('reserves capacity before advancing another asynchronous source', async () => {
  let release
  const held = new Promise(resolve => { release = resolve })
  const sent = [], errors = []
  let constructed = 0
  const pump = createLatestReplayPump({
    maxQueuedBytes: 128, maxFrameBytes: 128, maxConcurrent: 2,
    send: async frame => { sent.push(frame); await held; return 'ok' },
    yieldTurn: async () => {}, onError: error => errors.push(error),
  })
  async function *source() { constructed++; yield { body: 'x'.repeat(80) } }
  pump.enqueue('a', source)
  pump.enqueue('b', source)
  await new Promise(resolve => setTimeout(resolve, 10))
  const before = { constructed, sent: sent.length, errors: errors.length }
  release()
  for (let i = 0; i < 100 && pump.stats().viewers; i++) await new Promise(resolve => setTimeout(resolve, 1))
  assert.deepEqual(before, { constructed: 1, sent: 1, errors: 0 })
  assert.equal(sent.length, 2)
  assert.equal(pump.stats().viewers, 0)
  assert.equal(pump.stats().queuedBytes, 0)
})

test('canceling an active source releases its viewer slot after send', async () => {
  let release
  const held = new Promise(resolve => { release = resolve })
  const pump = createLatestReplayPump({ send: async () => { await held; return 'ok' } })
  pump.enqueue('cancel', [{ a: 1 }])
  await new Promise(resolve => setTimeout(resolve, 0))
  pump.cancel('cancel')
  release()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(pump.stats().viewers, 0)
})

test('a stalled source or send releases capacity on cancellation and deadline', async () => {
  const errors = [], sent = []
  const pump = createLatestReplayPump({
    operationTimeoutMs: 20, maxConcurrent: 1, maxRetries: 0,
    send: async frame => { if (frame.stall) return new Promise(() => {}); sent.push(frame); return 'ok' },
    onError: e => errors.push(e), yieldTurn: async () => {},
  })
  pump.enqueue('source', { async *[Symbol.asyncIterator]() { await new Promise(() => {}); yield {} } })
  await new Promise(resolve => setTimeout(resolve, 5))
  pump.cancel('source')
  pump.enqueue('send', [{ stall: true }])
  pump.enqueue('good', [{ good: true }])
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(sent.length, 1)
  assert.equal(pump.stats().active, 0)
  assert.equal(pump.stats().reservedBytes, 0)
  assert.equal(pump.stats().viewers, 0)
  assert.ok(errors.length >= 1)
})

test('private catchup identity cannot be superseded by a serialized viewer id', async () => {
  const recovery = Symbol('delivery-catchup')
  const sent = []
  const pump = createLatestReplayPump({ send: async f => { sent.push(f); return 'ok' }, yieldTurn: async () => {} })
  pump.enqueue(recovery, ['clear'])
  pump.enqueue('*', ['anonymous'])
  pump.enqueue(String(recovery), ['lookalike'])
  for (let i = 0; i < 50 && pump.stats().viewers; i++) await new Promise(resolve => setTimeout(resolve, 1))
  assert.deepEqual(sent.sort(), ['anonymous', 'clear', 'lookalike'])
})

test('same request on two transports neither cancels a replay nor rebuilds a completed replay', async (t) => {
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  const sent = []
  let release
  const first = new Promise(resolve => { release = resolve })
  const pump = createLatestReplayPump({ send: async frame => { sent.push(frame); if (sent.length === 1) await first; return 'ok' }, yieldTurn: async () => {} })
  const initial = pump.enqueue('browser', ['first', 'last'], null, 'same-id')
  await new Promise(resolve => setTimeout(resolve, 0))
  now += 61_000
  const duplicate = pump.enqueue('browser', ['duplicate'], null, 'same-id')
  release()
  for (let i = 0; i < 100 && pump.pending('browser'); i++) await new Promise(resolve => setTimeout(resolve, 1))
  assert.equal(duplicate.generation, initial.generation)
  assert.deepEqual(sent, ['first', 'last'])
  pump.enqueue('browser', ['late-duplicate'], null, 'same-id')
  for (let i = 0; i < 100 && pump.pending('browser'); i++) await new Promise(resolve => setTimeout(resolve, 1))
  assert.deepEqual(sent, ['first', 'last'])
  pump.enqueue('browser', ['recover-lost-response'], null, 'new-id')
  for (let i = 0; i < 100 && pump.pending('browser'); i++) await new Promise(resolve => setTimeout(resolve, 1))
  assert.deepEqual(sent, ['first', 'last', 'recover-lost-response'])
})
