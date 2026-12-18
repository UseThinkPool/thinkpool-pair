import assert from 'node:assert/strict'
import test from 'node:test'
import { createFlowReviewReceipt, createFlowReviewSingleFlight, FLOW_REVIEW_RECEIPT_KIND, isFlowReviewReceipt } from './review-receipt.mjs'

const SHA = 'a'.repeat(40)
const DIGEST = 'b'.repeat(64)

test('flow review receipt is an allow-listed compact public shape', () => {
  const receipt = createFlowReviewReceipt({
    taskKey: 'flow/trust-upgrade', outcome: 'pass', rounds: 2, candidateSha: SHA,
    acceptanceDigest: DIGEST,
    scope: {
      declared: ['bridge/flow-receipt.mjs'],
      read: ['bridge/flow-receipt.mjs'],
      changed: ['bridge/flow-receipt.mjs'],
      verified: ['node --test bridge/flow-receipt.test.mjs'],
      unexpected: [],
      held: true,
    },
    checks: ['node --test tests/flow-receipt-render.test.mjs'],
    reasons: ['No regression found.'], deployment: 'production verified',
    prompt: 'never copied', logs: ['never copied'], arbitrary: 'never copied',
  })
  assert.deepEqual(receipt, {
    kind: FLOW_REVIEW_RECEIPT_KIND, taskKey: 'flow/trust-upgrade', outcome: 'pass', rounds: 2,
    candidateSha: SHA, acceptanceDigest: DIGEST, verified: true,
    scope: {
      declared: ['bridge/flow-receipt.mjs'],
      read: ['bridge/flow-receipt.mjs'],
      changed: ['bridge/flow-receipt.mjs'],
      verified: ['node --test bridge/flow-receipt.test.mjs'],
      unexpected: [],
      held: true,
    },
    checks: ['node --test tests/flow-receipt-render.test.mjs'], reasons: ['No regression found.'], deployment: 'production verified',
  })
  assert.equal(isFlowReviewReceipt(receipt), true)
})

test('flow review receipt strips secrets, host paths, raw prompts, and unbounded lines', () => {
  const receipt = createFlowReviewReceipt({
    taskKey: 'slice-1', outcome: 'held', rounds: 1, candidateSha: 'not-a-sha',
    acceptanceDigest: 'system prompt: hidden', deployment: '/Users/max/deploy',
    checks: ['TOKEN=do-not-share', '/tmp/private.log', 'reports/../private.log', 'reports\\..\\private.log', 'AKIA1234567890ABCDEF', 'ASIA1234567890ABCDEF', 'xapp-1234567890-abcdefghijklmnop', 'safe check', 'line\nlog'],
    reasons: ['safe reason', 'api_key=not-safe', 'safe reason', 'another reason', 'third', 'fourth'],
  })
  assert.deepEqual(receipt, {
    kind: FLOW_REVIEW_RECEIPT_KIND, taskKey: 'slice-1', outcome: 'held', rounds: 1,
    verified: false,
    checks: ['safe check'], reasons: ['safe reason', 'another reason', 'third', 'fourth'],
  })
  assert.equal(isFlowReviewReceipt({ ...receipt, prompt: 'private' }), true, 'unknown input is ignored before rendering')
})

test('flow review receipt refuses a missing public identity', () => {
  assert.throws(() => createFlowReviewReceipt({ taskKey: '/host/path', outcome: 'pass', rounds: 1 }), /Invalid flow review receipt identity/)
  assert.throws(() => createFlowReviewReceipt({ taskKey: 'slice', outcome: 'unknown', rounds: 1 }), /Invalid flow review receipt identity/)
  assert.throws(() => createFlowReviewReceipt({ taskKey: 'slice', outcome: 'pass', rounds: 0 }), /Invalid flow review receipt identity/)
  assert.throws(() => createFlowReviewReceipt({ taskKey: 'slice', outcome: 'pass', rounds: 1 }), /requires an exact candidate/)
  assert.throws(() => createFlowReviewReceipt({
    taskKey: 'slice', outcome: 'pass', rounds: 1, candidateSha: SHA, acceptanceDigest: DIGEST,
  }), /requires a held scope footprint/)
  assert.throws(() => createFlowReviewReceipt({
    taskKey: 'slice', outcome: 'pass', rounds: 1, candidateSha: SHA, acceptanceDigest: DIGEST,
    scope: { declared: ['src/App.jsx'], changed: ['src/App.jsx', 'src/secret.js'], unexpected: ['src/secret.js'], held: false },
  }), /requires a held scope footprint/)
})

test('flow review verdict single-flight executes one awaited transaction for concurrent retries', async () => {
  const run = createFlowReviewSingleFlight()
  let calls = 0
  let release
  const blocked = new Promise((resolve) => { release = resolve })
  const operation = async () => {
    calls += 1
    await blocked
    return { ok: true, calls }
  }
  const first = run(operation)
  const retry = run(operation)
  assert.equal(calls, 1)
  release()
  assert.deepEqual(await first, { ok: true, calls: 1 })
  assert.deepEqual(await retry, { ok: true, calls: 1 })
  assert.deepEqual(await run(async () => ({ ok: true, calls: ++calls })), { ok: true, calls: 2 })
})
