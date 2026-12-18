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
  assert.equal(await sendPairBroadcast(channels, 'probe', { x: 1 }), 1)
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
    channel: { send: async ({ payload }) => { broker.resolve({ nonce: payload.nonce, value: 'fast' }); return 'ok' } },
  })
  broker = createPairBusBroker({ channels, randomId: () => 'nonce-fast' })
  assert.deepEqual(await broker.requestFirst('request', {}, 100), { nonce: 'nonce-fast', value: 'fast' })
  assert.equal(broker.pendingCount(), 0)
})

test('requests fail immediately when no pair channel is subscribed', async () => {
  const channels = new Map([['peer', { status: PAIR_BUS_STATUS.ERROR, channel: { send: async () => 'ok' } }]])
  const broker = createPairBusBroker({ channels, randomId: () => 'nonce-offline' })
  assert.equal(await broker.requestFirst('request', {}, 10_000), null)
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
