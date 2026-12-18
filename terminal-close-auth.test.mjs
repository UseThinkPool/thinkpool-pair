import { test } from 'node:test'
import assert from 'node:assert/strict'
import { authorizeTerminalClose, internalTerminalCloseReceipt } from './terminal-close-auth.mjs'

test('room close requires the current live lane capability and a request id', () => {
  const entry = { closeToken: 'fresh-capability' }
  assert.deepEqual(authorizeTerminalClose({ entry, payload: { closeToken: 'stale', requestId: 'req-1' } }), {
    ok: false,
    reason: 'invalid-capability',
  })
  assert.deepEqual(authorizeTerminalClose({ entry, payload: { closeToken: 'fresh-capability' } }), {
    ok: false,
    reason: 'missing-request-id',
  })
  const accepted = authorizeTerminalClose({
    entry,
    payload: { closeToken: 'fresh-capability', requestId: 'req-2', by: 'Maks', reason: 'remove-terminal' },
    now: 123,
  })
  assert.equal(accepted.ok, true)
  assert.deepEqual(accepted.receipt, {
    version: 1,
    source: 'room-ui',
    requestId: 'req-2',
    requestedBy: 'Maks',
    reason: 'remove-terminal',
    acceptedAt: 123,
  })
})

test('old clients without a capability cannot close a live lane', () => {
  assert.deepEqual(authorizeTerminalClose({ entry: { closeToken: 'fresh' }, payload: { requestId: 'legacy' } }), {
    ok: false,
    reason: 'invalid-capability',
  })
})

test('internal closes receive a durable normalized receipt', () => {
  assert.deepEqual(internalTerminalCloseReceipt({ source: 'agent-tool', reason: 'requested', requestedBy: 'parent', now: 456 }), {
    version: 1,
    source: 'agent-tool',
    requestId: null,
    requestedBy: 'parent',
    reason: 'requested',
    parentId: null,
    acceptedAt: 456,
  })
})
