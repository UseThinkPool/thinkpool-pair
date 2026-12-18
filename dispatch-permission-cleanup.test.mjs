import test from 'node:test'
import assert from 'node:assert/strict'
import { cancelDurableDispatchPermissions, cancelDurablePermissions, pendingDispatchItems, pendingDurablePermissionItems } from './dispatch-permission-cleanup.mjs'

const base = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', version: 1, status: 'pending', item_kind: 'approval', action_kind: 'dispatch',
  bridge_authority_id: 'bridge-1', local_authority_id: 'term-1', request_context: { permission_id: 'perm-old', terminal_ref: 'term-1' },
}

test('selects only the exact pending dispatch authority rows', () => {
  const selected = pendingDispatchItems([
    base,
    { ...base, id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', request_context: { permission_id: 'perm-new' } },
    { ...base, id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', action_kind: 'approval' },
    { ...base, id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', status: 'resolved' },
    { ...base, id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', local_authority_id: 'other' },
  ], { bridgeId: 'bridge-1', terminalId: 'term-1', permissionIds: ['perm-old'] })
  assert.deepEqual(selected.map((item) => item.id), [base.id])
})

test('restart cleanup includes ordinary tool and question approvals but not unrelated control rows', () => {
  const approval = { ...base, id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', action_kind: 'approval' }
  const unrelated = { ...base, id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', item_kind: 'feedback', action_kind: 'none' }
  assert.deepEqual(
    pendingDurablePermissionItems([base, approval, unrelated], { terminalId: 'term-1' }).map((item) => item.id),
    [base.id, approval.id],
  )
})

test('restart cleanup finds archived-terminal rows from older bridges but preserves the current bridge', () => {
  const archived = { ...base, id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', action_kind: 'approval', bridge_authority_id: 'bridge-old', local_authority_id: 'term-archived' }
  const current = { ...base, id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', action_kind: 'approval', bridge_authority_id: 'bridge-current', local_authority_id: 'term-live' }
  assert.deepEqual(
    pendingDurablePermissionItems([archived, current], { currentBridgeId: 'bridge-current' }).map((item) => item.id),
    [archived.id],
  )
})

test('supersession resolves only its pending durable dispatch with canceled', async () => {
  const calls = []
  const fetchImpl = async (url, options) => {
    calls.push({ url, options })
    const body = JSON.parse(options.body)
    if (String(url).endsWith('/list_code_pair_controls')) return { ok: true, json: async () => [base, { ...base, id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', request_context: { permission_id: 'perm-new' } }] }
    return { ok: true, json: async () => ({ ok: true, code: 'denied' }) }
  }
  const result = await cancelDurableDispatchPermissions({
    fetchImpl, supabaseUrl: 'https://example.supabase.co', anonKey: 'anon', token: 'owner-jwt', roomCode: 'room123',
    bridgeId: 'bridge-1', terminalId: 'term-1', permissionIds: ['perm-old'], reason: 'dispatch_superseded',
  })
  assert.equal(result.ok, true)
  assert.equal(result.canceled, 1)
  assert.equal(calls.length, 2)
  const resolution = JSON.parse(calls[1].options.body)
  assert.equal(resolution.p_item_id, base.id)
  assert.equal(resolution.p_resolution_code, 'canceled')
  assert.equal(resolution.p_resolution_payload.reason, 'dispatch_superseded')
  assert.equal(calls.every((call) => call.options.headers.Authorization === 'Bearer owner-jwt'), true)
})

test('restart sweep cancels every stale pending dispatch for its restored terminal', async () => {
  const resolved = []
  const fetchImpl = async (url, options) => {
    if (String(url).endsWith('/list_code_pair_controls')) return { ok: true, json: async () => [base] }
    resolved.push(JSON.parse(options.body).p_item_id)
    return { ok: true, json: async () => ({ ok: true, code: 'denied' }) }
  }
  const result = await cancelDurableDispatchPermissions({
    fetchImpl, supabaseUrl: 'https://example.supabase.co', anonKey: 'anon', token: 'owner-jwt', roomCode: 'room123',
    terminalId: 'term-1', reason: 'bridge_restarted',
  })
  assert.equal(result.ok, true)
  assert.deepEqual(resolved, [base.id])
})

test('restart sweep uses the historical row bridge authority, not the new process identity', async () => {
  const historical = { ...base, bridge_authority_id: 'bridge-before-restart' }
  let resolution = null
  const fetchImpl = async (url, options) => {
    if (String(url).endsWith('/list_code_pair_controls')) return { ok: true, json: async () => [historical] }
    resolution = JSON.parse(options.body)
    return { ok: true, json: async () => ({ ok: true, code: 'denied' }) }
  }
  await cancelDurableDispatchPermissions({
    fetchImpl, supabaseUrl: 'https://example.supabase.co', anonKey: 'anon', token: 'owner-jwt', roomCode: 'room123',
    terminalId: 'term-1', reason: 'bridge_restarted',
  })
  assert.equal(resolution.p_bridge_authority_id, 'bridge-before-restart')
})

test('restart sweep cancels a stale ordinary approval through its historical authority', async () => {
  const approval = { ...base, action_kind: 'approval', bridge_authority_id: 'bridge-before-restart' }
  let resolution = null
  const fetchImpl = async (url, options) => {
    if (String(url).endsWith('/list_code_pair_controls')) return { ok: true, json: async () => [approval] }
    resolution = JSON.parse(options.body)
    return { ok: true, json: async () => ({ ok: true, code: 'denied' }) }
  }
  const result = await cancelDurablePermissions({
    fetchImpl, supabaseUrl: 'https://example.supabase.co', anonKey: 'anon', token: 'owner-jwt', roomCode: 'room123',
    terminalId: 'term-1', reason: 'bridge_restarted',
  })
  assert.equal(result.ok, true)
  assert.equal(result.canceled, 1)
  assert.equal(resolution.p_item_id, approval.id)
  assert.equal(resolution.p_resolution_code, 'canceled')
})

test('room restart sweep cancels archived terminals through row-bound authority and leaves current rows live', async () => {
  const archived = { ...base, action_kind: 'approval', bridge_authority_id: 'bridge-old', local_authority_id: 'term-archived' }
  const current = { ...base, id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', action_kind: 'approval', bridge_authority_id: 'bridge-current', local_authority_id: 'term-live' }
  let resolution = null
  const fetchImpl = async (url, options) => {
    if (String(url).endsWith('/list_code_pair_controls')) return { ok: true, json: async () => [archived, current] }
    resolution = JSON.parse(options.body)
    return { ok: true, json: async () => ({ ok: true, code: 'denied' }) }
  }
  const result = await cancelDurablePermissions({
    fetchImpl, supabaseUrl: 'https://example.supabase.co', anonKey: 'anon', token: 'owner-jwt', roomCode: 'room123',
    currentBridgeId: 'bridge-current', reason: 'bridge_restarted',
  })
  assert.equal(result.ok, true)
  assert.equal(result.canceled, 1)
  assert.equal(resolution.p_item_id, archived.id)
  assert.equal(resolution.p_bridge_authority_id, 'bridge-old')
  assert.equal(resolution.p_local_authority_id, 'term-archived')
})
