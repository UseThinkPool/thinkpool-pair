import assert from 'node:assert/strict'
import test from 'node:test'
import { createFlowReviewReceipt } from './review-receipt.mjs'
import { registerPublicProof } from './public-proof.mjs'

const CID = '11111111-1111-4111-8111-111111111111'
const TERMINAL = '22222222-2222-4222-8222-222222222222'

function receipt(outcome = 'pass') {
  return createFlowReviewReceipt({
    taskKey: 'proof', outcome, rounds: 1,
    candidateSha: outcome === 'pass' ? 'a'.repeat(40) : undefined,
    acceptanceDigest: outcome === 'pass' ? 'b'.repeat(64) : undefined,
    scope: outcome === 'pass' ? {
      declared: ['bridge/public-proof.mjs'], read: [], changed: ['bridge/public-proof.mjs'],
      verified: ['node --test bridge/public-proof.test.mjs'], unexpected: [], held: true,
    } : undefined,
  })
}

test('bridge registers only the canonical safe receipt and keeps bearer auth private', async () => {
  let call
  const result = await registerPublicProof({
    webBase: 'https://thinkpool.io/', token: 'owner-jwt', room: 'ROOM42',
    sourceCid: CID, sourceTerminalId: TERMINAL, receipt: { ...receipt(), cid: CID },
    fetcher: async (url, options) => { call = { url, options }; return { ok: true, status: 201 } },
  })
  assert.deepEqual(result, { ok: true })
  assert.equal(call.url, 'https://thinkpool.io/api/proof-receipt')
  assert.equal(call.options.headers.Authorization, 'Bearer owner-jwt')
  const body = JSON.parse(call.options.body)
  assert.equal(body.receipt.cid, undefined)
  assert.equal(body.sourceCid, CID)
  assert.equal(body.sourceTerminalId, TERMINAL)
})

test('bridge skips held receipts and absorbs publication API failures', async () => {
  let calls = 0
  assert.deepEqual(await registerPublicProof({
    webBase: 'https://thinkpool.io', token: 'owner-jwt', room: 'ROOM42',
    sourceCid: CID, sourceTerminalId: TERMINAL, receipt: receipt('held'),
    fetcher: async () => { calls += 1; return { ok: true } },
  }), { ok: false, reason: 'ineligible' })
  assert.equal(calls, 0)

  assert.deepEqual(await registerPublicProof({
    webBase: 'https://thinkpool.io', token: 'owner-jwt', room: 'ROOM42',
    sourceCid: CID, sourceTerminalId: TERMINAL, receipt: receipt(),
    fetcher: async () => { throw new Error('offline') },
  }), { ok: false, reason: 'network' })
})
