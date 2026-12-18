import test from 'node:test'
import assert from 'node:assert/strict'
import { LANE_FORK_COMPARISON, resolveBranchCheckpoint } from './branch-checkpoint.mjs'

const sha = 'a'.repeat(40)
const result = { kind: 'result', cid: 'result-1', work: { version: 2, terminalId: 'parent-1', turnRev: 3, capturedAt: '2026-08-05T10:00:00.000Z', identity: { runtime: 'codex', laneRole: 'main' }, git: { worktreeState: 'clean', headSha: sha } } }

test('branch accepts only the bridge-owned clean checkpoint matching terminal, CID, and SHA', () => {
  assert.equal(resolveBranchCheckpoint({ parentTerminalId: 'parent-1', resultCid: 'result-1', sourceSha: sha, log: [result] }).ok, true)
  assert.equal(resolveBranchCheckpoint({ parentTerminalId: 'other', resultCid: 'result-1', sourceSha: sha, log: [result] }).ok, false)
  assert.equal(resolveBranchCheckpoint({ parentTerminalId: 'parent-1', resultCid: 'result-1', sourceSha: 'b'.repeat(40), log: [result] }).ok, false)
  assert.equal(resolveBranchCheckpoint({ parentTerminalId: 'parent-1', resultCid: 'missing', sourceSha: sha, log: [result] }).ok, false)
  assert.equal(resolveBranchCheckpoint({ parentTerminalId: 'parent-1', resultCid: 'result-1', sourceSha: sha, log: [{ ...result, work: { ...result.work, git: { worktreeState: 'dirty', headSha: sha } } }] }).ok, false)
})

test('/side and checkpoint branch remain intentionally different contracts', () => {
  assert.deepEqual(LANE_FORK_COMPARISON.side, { cwd: 'shared-parent', context: 'latest-bounded', lineage: 'mutable-parent' })
  assert.deepEqual(LANE_FORK_COMPARISON.branch, { cwd: 'isolated-managed-worktree', context: 'exact-result-only', lineage: 'immutable-checkpoint' })
})
