import test from 'node:test'
import assert from 'node:assert/strict'
import { BLOCKED_REASON, LIFECYCLE_STATE, canTransitionLifecycle, projectFlowLifecycle, projectLaneLifecycle, projectRecoveryWatermark } from './lane-lifecycle.mjs'

const S = Object.values(LIFECYCLE_STATE)

test('transition matrix is exhaustive and terminal states only restart with a new-work fact', () => {
  let observed = 0
  for (const from of S) for (const to of S) {
    observed++
    const expected = from === to || ![LIFECYCLE_STATE.FAILED, LIFECYCLE_STATE.DONE, LIFECYCLE_STATE.CANCELED].includes(from)
    assert.equal(canTransitionLifecycle(from, to), expected, `${from} -> ${to}`)
    if (!expected && to === LIFECYCLE_STATE.WORKING) assert.equal(canTransitionLifecycle(from, to, { beginsNewWork: true }), true)
  }
  assert.equal(observed, 25)
})

test('Claude and Codex terminal paths separate execution completion from verification', () => {
  const completed = projectLaneLifecycle({ events: [{ kind: 'result', subtype: 'success', cid: 'r', seq: 2 }] })
  assert.equal(completed.state, LIFECYCLE_STATE.DONE)
  assert.equal(completed.verified, false)
  assert.equal(projectLaneLifecycle({ events: [{ kind: 'result', subtype: 'success', verified: true, cid: 'r', seq: 2 }] }).verified, false)
  assert.equal(projectLaneLifecycle({ events: [{ kind: 'result', subtype: 'success', cid: 'r', seq: 2 }], verifiedCompletion: true }).verified, false)
  for (const subtype of ['aborted', 'interrupted', 'cancelled']) assert.equal(projectLaneLifecycle({ events: [{ kind: 'result', subtype }] }).state, LIFECYCLE_STATE.CANCELED)
  assert.equal(projectLaneLifecycle({ events: [{ kind: 'error', message: 'boom' }] }).state, LIFECYCLE_STATE.FAILED)
  assert.equal(projectLaneLifecycle({ events: [{ kind: 'error', subtype: 'unknown_event', message: 'unknown' }], busy: true }).state, LIFECYCLE_STATE.FAILED)
  assert.equal(projectLaneLifecycle({ events: [{ kind: 'result', subtype: 'error_during_execution' }] }).state, LIFECYCLE_STATE.FAILED)
})

test('repeated and out-of-order replay is idempotent', () => {
  const events = [
    { kind: 'result', subtype: 'success', cid: 'done', seq: 3 },
    { kind: 'assistant', cid: 'work', seq: 2 },
    { kind: 'assistant', cid: 'work', seq: 2 },
    { kind: 'you', cid: 'ask', seq: 1 },
  ]
  assert.deepEqual(projectLaneLifecycle({ events }), projectLaneLifecycle({ events: events.slice().reverse() }))
  assert.equal(projectLaneLifecycle({ events }).state, LIFECYCLE_STATE.DONE)
})

test('unsequenced transcript boundaries preserve source order', () => {
  const events = [{ kind: 'you' }, { kind: 'result', subtype: 'aborted' }, { kind: 'chat' }]
  assert.equal(projectLaneLifecycle({ events }).state, LIFECYCLE_STATE.CANCELED)
})

test('conflicting replay identities are deterministic and never authorize completion', () => {
  const events = [
    { kind: 'assistant', cid: 'work', seq: 1, ts: 1 },
    { kind: 'result', subtype: 'success', cid: 'done-a', seq: 2, ts: 2 },
    { kind: 'result', subtype: 'success', cid: 'done-b', seq: 2, ts: 3 },
  ]
  const forward = projectLaneLifecycle({ events })
  const backward = projectLaneLifecycle({ events: events.slice().reverse() })
  assert.deepEqual(forward, backward)
  assert.equal(forward.state, LIFECYCLE_STATE.BLOCKED)
  assert.equal(forward.reason, BLOCKED_REASON.UNKNOWN_GAP)
})

test('nested replay conflicts and unknown event kinds fail closed', () => {
  const nestedConflict = projectLaneLifecycle({ events: [
    { kind: 'assistant', cid: 'same', seq: 1, blocks: [{ type: 'text', text: 'first' }] },
    { kind: 'assistant', cid: 'same', seq: 1, blocks: [{ type: 'text', text: 'changed' }] },
  ] })
  assert.equal(nestedConflict.state, LIFECYCLE_STATE.BLOCKED)
  assert.equal(nestedConflict.reason, BLOCKED_REASON.UNKNOWN_GAP)
  const unknown = projectLaneLifecycle({ events: [{ kind: 'future_unregistered_kind', cid: 'u', seq: 1 }], busy: true })
  assert.equal(unknown.state, LIFECYCLE_STATE.BLOCKED)
  assert.equal(unknown.reason, BLOCKED_REASON.UNKNOWN_GAP)
})

test('blocked reasons and Flow adapter keep raw statuses as metadata', () => {
  assert.equal(projectLaneLifecycle({ pendingCount: 1 }).reason, BLOCKED_REASON.NEEDS_DECISION)
  assert.equal(projectLaneLifecycle({ stalled: true }).reason, BLOCKED_REASON.STALLED)
  assert.equal(projectLaneLifecycle({ offline: true }).reason, BLOCKED_REASON.OFFLINE)
  assert.equal(projectFlowLifecycle('cancelled').state, LIFECYCLE_STATE.CANCELED)
  assert.equal(projectFlowLifecycle('reviewing').state, LIFECYCLE_STATE.WORKING)
  assert.equal(projectFlowLifecycle('reverted').state, LIFECYCLE_STATE.BLOCKED)
  assert.equal(projectFlowLifecycle('done').state, LIFECYCLE_STATE.DONE)
  assert.equal(projectFlowLifecycle('done').verified, false)
})

test('safe continuation only explains a blocked lane and cannot upgrade verification', () => {
  const continuation = {
    version: 1, id: 'continuation-1', laneRef: 'lane-1', roomCode: 'ROOM-1', authorityRef: 'bridge-1',
    runtime: 'claude', capabilityId: 'lane_continuation', state: 'waiting_for_human',
    resumeKind: 'approval', resumeRef: { type: 'control_item', id: 'control-1' },
    executionBoundary: { state: 'Working', eventRef: { type: 'event', id: 'event-1' } }, verification: 'unverified', expiresAt: null,
  }
  const blocked = projectLaneLifecycle({ continuation })
  assert.equal(blocked.state, LIFECYCLE_STATE.BLOCKED)
  assert.equal(blocked.reason, BLOCKED_REASON.NEEDS_INPUT)
  assert.equal(blocked.verified, false)
  const completed = projectLaneLifecycle({ events: [{ kind: 'result', subtype: 'success' }], continuation })
  assert.equal(completed.state, LIFECYCLE_STATE.DONE)
  assert.equal(completed.verified, false)
})

test('recovery watermark carries the last proof, floor, epoch and explicit unknown gap', () => {
  const w = projectRecoveryWatermark({
    epoch: 7, floor: 40, offline: true, stale: true,
    events: [{ kind: 'assistant', cid: 'a', seq: 40 }, { kind: 'result', cid: 'b', seq: 44 }],
  })
  assert.deepEqual(w.lastProven, { cid: 'b', seq: 44, epoch: 7 })
  assert.deepEqual(w.unknownGap, { from: 41, to: 43, reason: 'out_of_order_or_trimmed', recoverable: true })
  assert.equal(w.floor, 40)
  assert.equal(w.transport, 'offline')
  assert.equal(w.freshness, 'stale')
  assert.equal(w.globalRollbackAvailable, false)
})

test('recovery watermark marks conflicting identities and foreign epochs as unknown', () => {
  const conflict = projectRecoveryWatermark({
    epoch: 4,
    events: [{ kind: 'assistant', cid: 'a', seq: 7 }, { kind: 'result', cid: 'b', seq: 7 }],
  })
  assert.equal(conflict.unknownGap.reason, 'conflicting_event_identity')
  const foreign = projectRecoveryWatermark({ epoch: 4, events: [{ kind: 'assistant', cid: 'old', seq: 3, epoch: 3 }] })
  assert.equal(foreign.lastProven, null)
  assert.equal(foreign.unknownGap.reason, 'foreign_epoch')
})

// 2026-12-17: a Hermes worker whose ACP startup failed emitted only a recoverable
// "turn failed" error (no `result`). With no process alive the lane stayed Working
// for hours and the dashboard read "2 agents working".
test('idle lane whose turn ended on a recoverable error is Failed, not Working', () => {
  const events = [
    { kind: 'you', text: 'task', seq: 1 },
    { kind: 'error', message: 'Hermes turn failed: Internal error', recoverable: true, seq: 2 },
  ]
  assert.equal(projectLaneLifecycle({ events, busy: false }).state, 'Failed')
})

test('a recoverable error mid-turn keeps a busy lane Working', () => {
  const events = [
    { kind: 'you', text: 'task', seq: 1 },
    { kind: 'error', message: 'model call stalled', recoverable: true, seq: 2 },
  ]
  assert.equal(projectLaneLifecycle({ events, busy: true }).state, 'Working')
})

test('a result after a recoverable error still ends Done', () => {
  const events = [
    { kind: 'you', text: 'task', seq: 1 },
    { kind: 'error', message: 'stalled, retrying', recoverable: true, seq: 2 },
    { kind: 'result', subtype: 'success', seq: 3 },
  ]
  assert.equal(projectLaneLifecycle({ events, busy: false }).state, 'Done')
})

test('a new turn after a failed one is Working again', () => {
  const events = [
    { kind: 'you', text: 'task', seq: 1 },
    { kind: 'error', message: 'Hermes turn failed', recoverable: true, seq: 2 },
    { kind: 'you', text: 'retry', seq: 3 },
  ]
  assert.equal(projectLaneLifecycle({ events, busy: true }).state, 'Working')
})

test('an idle lane with no error keeps its previous projection', () => {
  const events = [{ kind: 'you', text: 'task', seq: 1 }, { kind: 'assistant', blocks: [{ type: 'text', text: 'hi' }], seq: 2 }]
  assert.equal(projectLaneLifecycle({ events, busy: false }).state, 'Working')
})
