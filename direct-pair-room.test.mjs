import test from 'node:test'
import assert from 'node:assert/strict'
import { createStandalonePairResponder, standalonePairIdentity } from './direct-pair-room.mjs'

const A = '00000000-0000-0000-0000-000000000001'
const B = '00000000-0000-0000-0000-000000000002'

test('standalone pair identity is owner-only and requires one real partner', () => {
  const id = standalonePairIdentity({ row: { owner_id: A, participants: [B, A] }, myUid: A })
  assert.equal(id.partnerUid, B)
  assert.equal(id.topic, `tppair:${A}.${B}`)
  assert.equal(standalonePairIdentity({ row: { owner_id: B, participants: [A, B] }, myUid: A }), null)
  assert.equal(standalonePairIdentity({ row: { owner_id: A, participants: [A] }, myUid: A }), null)
})

test('standalone responder advertises only its room and reads only exact targets', () => {
  const responder = createStandalonePairResponder({
    room: 'M257UKYB', roomName: 'Conrad room', host: 'conrad-mac',
    formatPeek: ({ terminal }) => `peek:${terminal || 'all'}`,
    receivePost: async () => ({ ok: true }),
  })
  assert.deepEqual(responder.list({ nonce: 'n1' }), {
    nonce: 'n1', rooms: [{ code: 'M257UKYB', name: 'Conrad room', host: 'conrad-mac' }],
  })
  assert.equal(responder.peek({ nonce: 'n2', targetRoom: 'OTHER' }), null)
  assert.deepEqual(responder.peek({ nonce: 'n3', targetRoom: 'm257ukyb', terminal: 'agent' }), { nonce: 'n3', text: 'peek:agent' })
})

test('standalone responder preserves recipient approval handler and inbound rate limit', async () => {
  let calls = 0
  let clock = 100
  const responder = createStandalonePairResponder({
    room: 'M257UKYB', formatPeek: () => '', now: () => clock, postLimit: 1, postWindowMs: 50,
    receivePost: async ({ text }) => { calls += 1; return { ok: true, ref: text } },
  })
  assert.equal(await responder.post({ nonce: 'x', targetRoom: 'NOPE', text: 'ignore' }), null)
  assert.deepEqual(await responder.post({ nonce: 'a', targetRoom: 'M257UKYB', text: 'approved' }), { nonce: 'a', ok: true, ref: 'approved' })
  assert.match((await responder.post({ nonce: 'b', targetRoom: 'M257UKYB', text: 'blocked' })).error, /too many/i)
  assert.equal(calls, 1)
  clock = 151
  assert.equal((await responder.post({ nonce: 'c', targetRoom: 'M257UKYB', text: 'next' })).ok, true)
  assert.equal(calls, 2)
})
