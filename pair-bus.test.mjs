import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createPairBusBroker, mergePairRoomRoster, pairBusStatusFromRealtime,
  PAIR_BUS_STATUS, sendPairBroadcast,
} from './pair-bus.mjs'

test('pair channels are usable only after SUBSCRIBED and await send acknowledgement', async () => {
  const sends = []
  const channels = new Map([
    ['joining', { status: PAIR_BUS_STATUS.JOINING, channel: { send: async () => { sends.push('joining'); return 'ok' } } }],
    ['ready', { status: PAIR_BUS_STATUS.SUBSCRIBED, channel: { send: async (message) => { sends.push(message.event); return 'ok' } } }],
    ['failed', { status: PAIR_BUS_STATUS.SUBSCRIBED, channel: { send: async () => 'error' } }],
  ])
  assert.equal(await sendPairBroadcast(channels, 'ready', 'probe', { x: 1 }), true)
  for (const to of ['joining', 'failed', 'stranger', undefined]) assert.equal(await sendPairBroadcast(channels, to, 'probe', { x: 1 }), false)
  assert.deepEqual(sends, ['probe'])
  assert.equal(pairBusStatusFromRealtime('SUBSCRIBED'), PAIR_BUS_STATUS.SUBSCRIBED)
  assert.equal(pairBusStatusFromRealtime('CHANNEL_ERROR'), PAIR_BUS_STATUS.ERROR)
  assert.equal(pairBusStatusFromRealtime('CLOSED'), PAIR_BUS_STATUS.CLOSED)
})

test('request waiter exists before a synchronous-fast response arrives', async () => {
  const channels = new Map()
  let broker
  channels.set('peer', {
    status: PAIR_BUS_STATUS.SUBSCRIBED,
    channel: { send: async ({ payload }) => { broker.resolve('peer', { nonce: payload.nonce, value: 'fast' }); return 'ok' } },
  })
  broker = createPairBusBroker({ channels, randomId: () => 'nonce-fast' })
  assert.deepEqual(await broker.requestFirst('peer', 'request', {}, 100), { nonce: 'nonce-fast', value: 'fast' })
  assert.equal(broker.pendingCount(), 0)
})

test('requests fail immediately when no pair channel is subscribed', async () => {
  const channels = new Map([['peer', { status: PAIR_BUS_STATUS.ERROR, channel: { send: async () => 'ok' } }]])
  const broker = createPairBusBroker({ channels, randomId: () => 'nonce-offline' })
  assert.equal(await broker.requestFirst('peer', 'request', {}, 10_000), null)
  assert.equal(broker.pendingCount(), 0)
})

test('authorized paired rooms remain listed offline and live replies upgrade them', () => {
  const authorized = [
    { code: 'REMOTE1', name: 'Conrad room', owner_id: 'conrad' },
    { code: 'LOCAL1', name: 'Mine', owner_id: 'max' },
  ]
  assert.deepEqual(mergePairRoomRoster({ authorized, myUid: 'max', localCodes: ['LOCAL1'] }), [
    { code: 'REMOTE1', name: 'Conrad room', online: false },
  ])
  assert.deepEqual(mergePairRoomRoster({ authorized, replies: [{ rooms: [{ code: 'REMOTE1', name: 'Conrad room', host: 'Conrads-Mac' }] }], myUid: 'max', localCodes: ['LOCAL1'] }), [
    { code: 'REMOTE1', name: 'Conrad room', host: 'Conrads-Mac', online: true },
  ])
})

// The broker's own timers never keep a bridge alive, so these tests hold the loop open.
const holdOpen = (t) => { const timer = setTimeout(() => {}, 5000); t.after(() => clearTimeout(timer)) }

test('a request reaches only its own partner, and only that partner can answer it', async (t) => {
  holdOpen(t)
  const seen = { ann: [], bo: [] }
  const channels = new Map(Object.keys(seen).map((uid) => [uid, {
    status: PAIR_BUS_STATUS.SUBSCRIBED, channel: { send: async (message) => { seen[uid].push(message.payload); return 'ok' } },
  }]))
  let n = 0
  const broker = createPairBusBroker({ channels, randomId: () => `nonce-${++n}` })
  const post = broker.requestFirst('ann', 'peer-post-req', { text: 'for Ann' }, 1000)
  const list = broker.requestCollect('ann', 'peer-list-req', {}, 20)
  assert.equal(broker.resolve('bo', { nonce: 'nonce-1', ok: true }), false)
  assert.equal(broker.resolve('bo', { nonce: 'nonce-2', rooms: [{ code: 'BOROOM' }] }), false)
  assert.equal(broker.resolve('ann', { nonce: 'nonce-1', ok: true, ref: 'x' }), true)
  assert.deepEqual(await post, { nonce: 'nonce-1', ok: true, ref: 'x' })
  assert.deepEqual(await list, [])
  assert.equal(seen.ann.length, 2)
  assert.deepEqual(seen.bo, [])
  assert.equal(await broker.requestFirst(undefined, 'peer-post-req', { text: 'x' }, 1000), null, 'a room without a partner sends nothing')
  assert.equal(seen.ann.length + seen.bo.length, 2)
})

test('a second computer that does not serve the room cannot answer for the one that does', async (t) => {
  holdOpen(t)
  const channels = new Map([['ann', { status: PAIR_BUS_STATUS.SUBSCRIBED, channel: { send: async () => 'ok' } }]])
  let n = 0
  const broker = createPairBusBroker({ channels, randomId: () => `n${++n}` })
  const wrong = (nonce) => ({ nonce, error: 'Room ANNROOM is not a room this device shares with you.' })
  const post = broker.requestFirst('ann', 'peer-post-req', {}, 1000)
  broker.resolve('ann', wrong('n1'))
  broker.resolve('ann', { nonce: 'n1', ok: true })
  assert.deepEqual(await post, { nonce: 'n1', ok: true })
  const alone = broker.requestFirst('ann', 'peer-post-req', {}, 20)
  broker.resolve('ann', wrong('n2'))
  assert.deepEqual(await alone, wrong('n2'), 'reported when nobody else answers')
  assert.equal(broker.pendingCount(), 0)
})
