import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeErrorRecovery, recoveryCodeEvent } from './error-recovery.mjs'

const input = { runtime: 'codex', capabilityId: 'request_user_input', code: 'upstream_timeout', retryable: true }

test('recovery policy is deterministic, bounded, and does not carry arbitrary error prose', () => {
  const first = normalizeErrorRecovery({ ...input, attempt: 1, evidenceRefs: [{ type: 'event', id: 'evt-1' }] })
  const second = normalizeErrorRecovery({ ...input, attempt: 1, detail: '/Users/max/secret sk-should-not-leak', evidenceRefs: [{ type: 'event', id: 'evt-1', token: 'nope' }] })
  assert.deepEqual(first, second)
  assert.equal(first.next, 'retry')
  assert.equal(first.maxAttempts, 3)
  assert.equal(first.verified, undefined)
  assert.equal(JSON.stringify(first).includes('secret'), false)
})

test('retry exhaustion is explicit needs-input and never verified', () => {
  const exhausted = normalizeErrorRecovery({ ...input, attempt: 99 })
  assert.equal(exhausted.attempt, 3)
  assert.equal(exhausted.next, 'ask_human')
  assert.equal(exhausted.retryable, false)
  const event = recoveryCodeEvent({ ...input, attempt: 3 })
  assert.equal(event.kind, 'needs-input')
  assert.equal(event.verified, false)
  assert.doesNotMatch(event.message, /timeout|secret|\/Users/)
})

test('invalid runtime/capability input fails closed and stops', () => {
  const recovery = normalizeErrorRecovery({ runtime: 'unknown', capabilityId: 'anything', code: 'bad path /tmp/nope', retryable: true })
  assert.equal(recovery.code, 'invalid_recovery_input')
  assert.equal(recovery.next, 'stop')
  assert.ok(recovery.maxAttempts <= 3)
})
