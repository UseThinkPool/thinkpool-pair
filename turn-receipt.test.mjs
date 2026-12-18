import test from 'node:test'
import assert from 'node:assert/strict'
import { claimTurnReceipt } from './turn-receipt.mjs'

test('a visible transcript row is not an agent-command receipt', () => {
  const entry = {
    log: [{ kind: 'you', cid: 'queued-after-stop' }],
    receivedTurnCids: new Set(),
  }

  assert.deepEqual(claimTurnReceipt(entry, 'queued-after-stop'), {
    duplicate: false,
    claimed: true,
  })
})

test('the persisted command registry collapses a real retry', () => {
  const entry = { receivedTurnCids: new Set(['accepted-turn']) }
  assert.deepEqual(claimTurnReceipt(entry, 'accepted-turn'), {
    duplicate: true,
    claimed: false,
  })
})

test('the command registry remains bounded', () => {
  const entry = { receivedTurnCids: new Set(['old-a', 'old-b']) }
  claimTurnReceipt(entry, 'new-c', 2)
  assert.deepEqual([...entry.receivedTurnCids], ['old-b', 'new-c'])
})
