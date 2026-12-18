import test from 'node:test'
import assert from 'node:assert/strict'
import { RUNTIME_CAPABILITIES, admitRuntimeCapability, isSecretFreeRoomPayload, runtimeCapability, runtimeSupportsCapability, validateRuntimeCapabilityInput } from './runtime-contract.mjs'

test('every required semantic capability is versioned and supported by every structured runtime', () => {
  const required = ['request_user_input', 'request_permission', 'terminal_interrupt', 'lane_continuation']
  assert.deepEqual(RUNTIME_CAPABILITIES.map((entry) => entry.id), required)
  for (const capability of RUNTIME_CAPABILITIES) {
    assert.equal(capability.version, 1)
    assert.equal(capability.secretFreeRoomPayload, true)
    for (const runtime of ['claude', 'codex', 'hermes']) assert.equal(runtimeSupportsCapability(runtime, capability.id), true)
  }
})

test('capability admission rejects unregistered, invalid, and runtime-mismatched inputs', () => {
  assert.deepEqual(admitRuntimeCapability({ runtime: 'claude', capabilityId: 'not_real', input: {} }), { ok: false, code: 'unregistered_capability' })
  assert.deepEqual(admitRuntimeCapability({ runtime: 'other', capabilityId: 'terminal_interrupt', input: {} }), { ok: false, code: 'runtime_capability_mismatch' })
  assert.deepEqual(admitRuntimeCapability({ runtime: 'codex', capabilityId: 'request_user_input', input: {} }), { ok: false, code: 'invalid_capability_input' })
  assert.deepEqual(admitRuntimeCapability({ runtime: 'codex', capabilityId: 'request_user_input', input: { questions: [{}] } }), { ok: false, code: 'invalid_capability_input' })
  assert.equal(validateRuntimeCapabilityInput('terminal_interrupt', {}), true)
  assert.equal(runtimeCapability('terminal_interrupt').authority, 'bridge')
})

test('room payload gate refuses credentials, host paths, and private reasoning prose', () => {
  for (const payload of [
    { token: 'not-even-used' },
    { ref: '/Users/max/private-repo' },
    { note: 'include the raw transcript please' },
    { note: 'sk-abcdefghijklmnopqrstuvwxyz' },
  ]) assert.equal(isSecretFreeRoomPayload(payload), false)
  assert.equal(isSecretFreeRoomPayload({ ref: { type: 'control_item', id: 'item-1' } }), true)
  assert.deepEqual(admitRuntimeCapability({
    runtime: 'hermes', capabilityId: 'terminal_interrupt', input: {}, roomPayload: { path: '/tmp/nope' },
  }), { ok: false, code: 'unsafe_room_payload' })
})
