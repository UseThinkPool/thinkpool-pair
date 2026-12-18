import test from 'node:test'
import assert from 'node:assert/strict'
import {
  admitAbortRequest,
  queueAbortBarrier,
  takePendingAbortRequest,
  waitForAbortBarrier,
} from './abort-turn-barrier.mjs'

const deferred = () => {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

test('a turn waits for the active abort to settle', async () => {
  const abort = deferred()
  const entry = {}
  queueAbortBarrier(entry, () => abort.promise)
  let accepted = false
  const turn = waitForAbortBarrier(entry).then(() => { accepted = true })

  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(accepted, false)
  abort.resolve()
  await turn
  assert.equal(accepted, true)
  assert.equal(entry._abortBarrier, null)
})

test('repeated aborts serialize and the turn waits for both', async () => {
  const first = deferred()
  const second = deferred()
  const calls = []
  const entry = {}
  queueAbortBarrier(entry, () => { calls.push('first'); return first.promise })
  queueAbortBarrier(entry, () => { calls.push('second'); return second.promise })
  let accepted = false
  const turn = waitForAbortBarrier(entry).then(() => { accepted = true })

  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(calls, ['first'])
  first.resolve()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(calls, ['first', 'second'])
  assert.equal(accepted, false)
  second.resolve()
  await turn
  assert.equal(accepted, true)
})

test('matching revision aborts the active turn and duplicate transport delivery collapses', () => {
  const entry = { session: {}, _turnRev: 7, _busyAnn: true }
  const payload = { cid: 'stop-1', turnRev: 7, turnCid: 'turn-7' }
  assert.deepEqual(admitAbortRequest(entry, payload), {
    action: 'abort',
    code: 'accepted',
    currentTurnRev: 7,
    targetTurnRev: 7,
  })
  assert.deepEqual(admitAbortRequest(entry, payload), {
    action: 'duplicate',
    code: 'duplicate',
    currentTurnRev: 7,
  })
})

test('delayed Stop cannot cross a newer turn revision', () => {
  const entry = { session: {}, _turnRev: 8, _busyAnn: true }
  assert.deepEqual(
    admitAbortRequest(entry, { cid: 'late-stop', turnRev: 7, turnCid: 'turn-7' }),
    { action: 'reject', code: 'stale_turn', currentTurnRev: 8 },
  )
})

test('old clients cannot issue an unversioned abort against whatever is current', () => {
  const entry = { session: {}, _turnRev: 8, _busyAnn: true }
  assert.deepEqual(
    admitAbortRequest(entry, { cid: 'legacy-stop' }),
    { action: 'reject', code: 'missing_turn_revision', currentTurnRev: 8 },
  )
  assert.deepEqual(
    admitAbortRequest(entry, { turnRev: 8 }),
    { action: 'reject', code: 'missing_abort_id', currentTurnRev: 8 },
  )
})

test('Stop arriving before its exact next turn defers, then follows only that cid', () => {
  const entry = { session: {}, _turnRev: 4, _busyAnn: false }
  assert.deepEqual(
    admitAbortRequest(entry, { cid: 'stop-5', turnRev: 5, turnCid: 'turn-5' }),
    {
      action: 'defer',
      code: 'awaiting_turn',
      currentTurnRev: 4,
      targetTurnRev: 5,
    },
  )
  assert.equal(takePendingAbortRequest(entry, { turnRev: 4, turnCid: 'turn-4' }), null)
  assert.deepEqual(
    takePendingAbortRequest(entry, { turnRev: 5, turnCid: 'turn-5' }),
    { cid: 'stop-5', turnRev: 5, turnCid: 'turn-5' },
  )
})

test('a different turn consuming the predicted revision supersedes deferred Stop', () => {
  const entry = { session: {}, _turnRev: 4, _busyAnn: false }
  admitAbortRequest(entry, { cid: 'stop-5', turnRev: 5, turnCid: 'intended-turn' })
  assert.equal(
    takePendingAbortRequest(entry, { turnRev: 5, turnCid: 'different-turn' }),
    null,
  )
  assert.equal(entry._pendingAbortRequest, null)
})

test('idle settled and implausibly future revisions are rejected', () => {
  const idle = { session: {}, _turnRev: 7, _busyAnn: false }
  assert.deepEqual(
    admitAbortRequest(idle, { cid: 'settled', turnRev: 7, turnCid: 'turn-7' }),
    { action: 'reject', code: 'turn_already_settled', currentTurnRev: 7 },
  )
  assert.deepEqual(
    admitAbortRequest(idle, { cid: 'future', turnRev: 9, turnCid: 'turn-9' }),
    { action: 'reject', code: 'future_turn', currentTurnRev: 7 },
  )
})

test('reconnect ordering: Stop first aborts only its later matching turn', async () => {
  let abortCalls = 0
  const entry = {
    session: { abort: async () => { abortCalls += 1 } },
    _turnRev: 12,
    _busyAnn: false,
  }
  const decision = admitAbortRequest(entry, {
    cid: 'stop-13',
    turnRev: 13,
    turnCid: 'turn-13',
  })
  assert.equal(decision.action, 'defer')

  entry._turnRev = 13
  entry._busyAnn = true
  const pending = takePendingAbortRequest(entry, { turnRev: 13, turnCid: 'turn-13' })
  assert.ok(pending)
  await queueAbortBarrier(entry)
  assert.equal(abortCalls, 1)
})

test('reconnect ordering: newer turn first makes the delayed old Stop inert', async () => {
  let abortCalls = 0
  const entry = {
    session: { abort: async () => { abortCalls += 1 } },
    _turnRev: 14,
    _busyAnn: true,
  }
  const decision = admitAbortRequest(entry, {
    cid: 'late-stop-13',
    turnRev: 13,
    turnCid: 'turn-13',
  })
  if (decision.action === 'abort') await queueAbortBarrier(entry)
  assert.equal(decision.code, 'stale_turn')
  assert.equal(abortCalls, 0)
})
