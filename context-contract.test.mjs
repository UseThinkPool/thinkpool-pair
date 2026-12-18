import test from 'node:test'
import assert from 'node:assert/strict'
import { buildContextManifest, formatRoomContextProjection, projectRoomContext } from './context-contract.mjs'

const bundle = { version: 18, hash: 'a'.repeat(64) }

test('context manifest is deterministic, ordered, bounded, and metadata-only', () => {
  const sources = [
    { kind: 'approved_human_response', value: 'approved', ref: { type: 'control_item', id: 'control-1' } },
    { kind: 'flow_slice_digest', value: 'summary', ref: { type: 'flow_digest', id: 'digest-1' } },
    { kind: 'current_user_turn', value: 'Fix the parser.' },
    { kind: 'room_now_delta', value: 'two lanes active' },
  ]
  const first = buildContextManifest({ promptBundle: bundle, sources })
  const second = buildContextManifest({ promptBundle: bundle, sources: [...sources].reverse() })
  assert.deepEqual(first, second)
  assert.equal(first.hash.length, 64)
  assert.deepEqual(first.sources.map((source) => source.kind), ['current_user_turn', 'room_now_delta', 'flow_slice_digest', 'approved_human_response'])
  assert.deepEqual(first.omissions, ['raw_pty', 'credentials', 'absolute_paths', 'unapproved_cross_room'])
  assert.equal(JSON.stringify(first).includes('Fix the parser.'), false)
})

test('unsafe, oversized, unapproved, and unknown context sources are refused', () => {
  const manifest = buildContextManifest({ promptBundle: bundle, sources: [
    { kind: 'current_user_turn', value: '/Users/max/private-project' },
    { kind: 'room_now_delta', value: 'x'.repeat(5000) },
    { kind: 'flow_slice_digest', value: 'safe', ref: { type: 'flow_digest', id: '../escape' } },
    { kind: 'unapproved_cross_room', value: 'nope' },
    { kind: 'approved_human_response', value: Array.from({ length: 10 }, () => 'x'.repeat(1000)), ref: { type: 'control_item', id: 'oversized-object' } },
  ] })
  assert.deepEqual(manifest.sources, [])
})

test('ROOM NOW projection retains only safe lane aggregates and counts worktrees', () => {
  const room = `Other lanes:\n- 0f2fbc3b · "Animations" · agent · Working · 2s ago — assistant: /Users/max/nope\nActive git worktrees:\n- /Users/max/project abc1234 [branch]`
  assert.deepEqual(projectRoomContext(room), { lanes: [{ ref: '0f2fbc3b', title: 'Animations', state: 'Working' }], worktreeCount: 1 })
  const output = formatRoomContextProjection(room)
  assert.match(output, /0f2fbc3b · Animations · Working/)
  assert.match(output, /Active git worktrees: 1/)
  assert.doesNotMatch(output, /\/Users\/|assistant:|nope/)
})
