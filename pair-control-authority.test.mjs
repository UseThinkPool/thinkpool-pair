import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchPairControlDeliveryAuthority, verifyPairControlDeliveryAuthority } from './pair-control-authority.mjs'

const actor = '11111111-1111-4111-8111-111111111111'
const item = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', session_code: 'ROOM123', status: 'resolved', version: 2,
  item_kind: 'approval', action_kind: 'approval', resolution_policy: 'either_member', required_actor_id: null,
  resolution_code: 'approved', resolution_payload: { decision: 'allow' }, resolved_by: actor,
  bridge_authority_id: 'bridge-1', local_authority_id: 'term-1',
  request_context: { permission_id: 'permission-1', terminal_ref: 'term-1' },
}
const payload = {
  term: 'term-1', id: 'permission-1', decision: 'allow',
  controlItemId: item.id, controlVersion: 2, attemptKey: 'delivery:authority-1',
}
const attempts = [{ actor_id: actor, item_version: 2, correlation_key: payload.attemptKey, payload: { data: { transport: 'code-perm' } } }]

test('public permission transport needs the exact durable item and unique attempt', () => {
  assert.equal(verifyPairControlDeliveryAuthority({ item, attempts, payload, roomCode: 'ROOM123', bridgeId: 'bridge-1', ownerId: actor }).ok, true)
  for (const changed of [
    { ...payload, decision: 'deny' },
    { ...payload, controlVersion: 3 },
    { ...payload, attemptKey: 'delivery:changed' },
    { ...payload, term: 'term-2' },
  ]) assert.equal(verifyPairControlDeliveryAuthority({ item, attempts, payload: changed, roomCode: 'ROOM123', bridgeId: 'bridge-1', ownerId: actor }).ok, false)
  assert.equal(verifyPairControlDeliveryAuthority({ item, attempts: [], payload, roomCode: 'ROOM123', bridgeId: 'bridge-1', ownerId: actor }).code, 'delivery_attempt_unverified')
  assert.equal(verifyPairControlDeliveryAuthority({ item, attempts: [...attempts, ...attempts], payload, roomCode: 'ROOM123', bridgeId: 'bridge-1', ownerId: actor }).ok, false)
  for (const changed of [
    { ...item, item_kind: 'external_action' },
    { ...item, action_kind: 'bridge' },
    { ...item, resolution_policy: 'actor', required_actor_id: actor },
  ]) assert.equal(verifyPairControlDeliveryAuthority({ item: changed, attempts, payload, roomCode: 'ROOM123', bridgeId: 'bridge-1', ownerId: actor }).ok, false)
})

test('denial delivery is authorized only from a durable denied resolution', () => {
  const deniedItem = { ...item, status: 'denied', resolution_code: 'rejected', resolution_payload: { decision: 'deny' } }
  assert.equal(verifyPairControlDeliveryAuthority({ item: deniedItem, attempts, payload: { ...payload, decision: 'deny' }, roomCode: 'ROOM123', bridgeId: 'bridge-1', ownerId: actor }).ok, true)
})

test('Codex answer maps come only from the durable resolution, never the broadcast', () => {
  const answers = { language: { answers: ['TypeScript'] }, detail: { answers: ['strict'] } }
  const result = verifyPairControlDeliveryAuthority({
    item: { ...item, resolution_code: 'answered', resolution_payload: { decision: 'answer:Language: TypeScript', answers, responder: { id: actor, name: 'Maks' } } },
    attempts,
    payload: { ...payload, decision: 'answer:Language: TypeScript', answers: { language: { answers: ['forged'] } } },
    roomCode: 'ROOM123', bridgeId: 'bridge-1', ownerId: actor,
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.answers, answers)
  assert.deepEqual(result.responder, { id: actor, name: 'Maks' })
})

test('responder name is accepted only when its durable id matches resolved_by', () => {
  const result = verifyPairControlDeliveryAuthority({
    item: { ...item, resolution_payload: { decision: 'allow', responder: { id: '22222222-2222-4222-8222-222222222222', name: 'forged' } } },
    attempts, payload, roomCode: 'ROOM123', bridgeId: 'bridge-1', ownerId: actor,
  })
  assert.deepEqual(result.responder, { id: actor, name: null })
})

test('authority fetch uses owner-authenticated, row-scoped reads and fails closed', async () => {
  const seen = []
  const fetchImpl = async (url, options) => {
    seen.push({ url: String(url), options })
    return { ok: true, json: async () => String(url).includes('code_pair_control_items') ? [item] : attempts }
  }
  const result = await fetchPairControlDeliveryAuthority({
    fetchImpl, supabaseUrl: 'https://example.supabase.co', anonKey: 'anon', token: 'owner-jwt',
    roomCode: 'ROOM123', bridgeId: 'bridge-1', payload, ownerId: actor,
  })
  assert.equal(result.ok, true)
  assert.equal(seen.length, 2)
  assert.ok(seen.every((call) => call.options.headers.Authorization === 'Bearer owner-jwt'))
  assert.match(seen[0].url, /id=eq\.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/)
  assert.match(seen[1].url, /event_type=eq\.delivery_attempted/)
  assert.equal((await fetchPairControlDeliveryAuthority({ ...result, payload })).ok, false)
})

test('only the room owner can resolve a host-action card, even if the database let a partner', () => {
  const partner = '22222222-2222-4222-8222-222222222222'
  const partnerItem = { ...item, resolved_by: partner }
  const partnerAttempts = [{ ...attempts[0], actor_id: partner }]
  assert.equal(verifyPairControlDeliveryAuthority({ item: partnerItem, attempts: partnerAttempts, payload, roomCode: 'ROOM123', bridgeId: 'bridge-1', ownerId: actor }).code, 'owner_required')
  assert.equal(verifyPairControlDeliveryAuthority({ item, attempts, payload, roomCode: 'ROOM123', bridgeId: 'bridge-1' }).code, 'owner_required', 'unknown owner fails closed')
  const deniedByPartner = { ...partnerItem, status: 'denied', resolution_code: 'rejected', resolution_payload: { decision: 'deny' } }
  assert.equal(verifyPairControlDeliveryAuthority({ item: deniedByPartner, attempts: partnerAttempts, payload: { ...payload, decision: 'deny' }, roomCode: 'ROOM123', bridgeId: 'bridge-1', ownerId: actor }).ok, false)
})

test('authority fetch refuses to run without the room owner id', async () => {
  let called = 0
  const result = await fetchPairControlDeliveryAuthority({
    fetchImpl: async () => { called += 1; return { ok: true, json: async () => [] } },
    supabaseUrl: 'https://example.supabase.co', anonKey: 'anon', token: 'owner-jwt',
    roomCode: 'ROOM123', bridgeId: 'bridge-1', payload,
  })
  assert.equal(result.ok, false)
  assert.equal(called, 0)
})
