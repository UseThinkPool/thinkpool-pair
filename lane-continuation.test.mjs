import test from 'node:test'
import assert from 'node:assert/strict'
import { createContinuationDispatcher, isBridgeContinuationDispatcher, isSafeContinuationProjection } from './lane-continuation.mjs'

const base = (overrides = {}) => ({
  id: 'continue-1', laneRef: 'lane-1', runtime: 'codex', capabilityId: 'lane_continuation',
  state: 'waiting_for_human', resumeKind: 'approval', resumeRef: { type: 'control_item', id: 'control-1' },
  executionBoundary: { state: 'Working', eventRef: { type: 'event', id: 'event-1' } }, expiresAt: 2_000,
  ...overrides,
})

test('continuations are safe, room-bound, and create idempotently', () => {
  const dispatcher = createContinuationDispatcher({ roomCode: 'ROOM-1', authorityRef: 'bridge-1', now: () => 1_000 })
  assert.equal(isBridgeContinuationDispatcher(dispatcher), true)
  const first = dispatcher.create(base())
  assert.equal(first.code, 'created')
  assert.equal(first.record.verification, 'unverified')
  assert.equal(Object.isFrozen(first.record.resumeRef), true)
  assert.equal(dispatcher.create(base()).code, 'idempotent')
  assert.equal(dispatcher.create(base({ laneRef: 'other-lane' })).code, 'continuation_conflict')
  assert.equal(isSafeContinuationProjection({ ...base(), verification: 'verified' }), false)
  assert.equal(isSafeContinuationProjection(base({ resumeRef: { type: 'control_item', id: '../leak' } })), false)
})

test('continuation consume requires pair-control authority and rejects stale or foreign attempts', () => {
  let now = 1_000
  const dispatcher = createContinuationDispatcher({ roomCode: 'ROOM-1', authorityRef: 'bridge-1', now: () => now })
  dispatcher.create(base())
  assert.equal(dispatcher.consume({ id: 'continue-1', roomCode: 'ROOM-2', authorityRef: 'bridge-1', control: {} }).code, 'continuation_authority_mismatch')
  assert.equal(dispatcher.consume({ id: 'continue-1', roomCode: 'ROOM-1', authorityRef: 'bridge-1', control: { authorized: true, roomCode: 'ROOM-1', authorityRef: 'bridge-1', resumeRef: { type: 'control_item', id: 'forged' } } }).code, 'continuation_control_unverified')
  now = 2_001
  assert.equal(dispatcher.consume({ id: 'continue-1', roomCode: 'ROOM-1', authorityRef: 'bridge-1', control: { authorized: true, roomCode: 'ROOM-1', authorityRef: 'bridge-1', resumeRef: base().resumeRef } }).code, 'continuation_stale')
})

test('interrupt cancels permanently and never emits an auto-resume command', () => {
  const dispatcher = createContinuationDispatcher({ roomCode: 'ROOM-1', authorityRef: 'bridge-1' })
  dispatcher.create(base())
  const canceled = dispatcher.cancel({ id: 'continue-1', roomCode: 'ROOM-1', authorityRef: 'bridge-1' })
  assert.equal(canceled.code, 'canceled')
  assert.equal(canceled.record.state, 'canceled')
  assert.equal(canceled.record.executionBoundary.state, 'Canceled')
  assert.equal(canceled.record.verification, 'unverified')
  assert.equal(dispatcher.consume({ id: 'continue-1', roomCode: 'ROOM-1', authorityRef: 'bridge-1', control: { authorized: true, roomCode: 'ROOM-1', authorityRef: 'bridge-1', resumeRef: base().resumeRef } }).code, 'continuation_canceled')
  assert.equal(dispatcher.cancel({ id: 'continue-1', roomCode: 'ROOM-1', authorityRef: 'bridge-1' }).code, 'idempotent_cancel')
})
