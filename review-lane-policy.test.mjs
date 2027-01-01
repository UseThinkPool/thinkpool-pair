import test from 'node:test'
import assert from 'node:assert/strict'
import { restoredReviewState, reviewLaneToolDecision, REVIEW_LANE_ALLOWED_TOOLS, REVIEW_LANE_ALLOWED_MCP_TOOLS } from './review-lane-policy.mjs'

// Every allowlisted tool allows.
test('review lane allows exactly the read-only allowlist', () => {
  const allowed = [
    'Read', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch', 'TodoWrite', 'ToolSearch',
    'mcp__thinkpool__read_review_file',
    'mcp__thinkpool__run_review_check',
    'mcp__thinkpool__read_terminal',
    'mcp__thinkpool__project_intelligence',
    'mcp__thinkpool__search_past_work',
    'mcp__thinkpool__read_mcp_flight_recorder',
  ]
  for (const toolName of allowed) {
    const d = reviewLaneToolDecision({ toolName, input: {} })
    assert.equal(d.allow, true, `${toolName} must be allowed`)
    assert.equal(typeof d.reason, 'string')
  }
  assert.equal(allowed.length, REVIEW_LANE_ALLOWED_TOOLS.size + REVIEW_LANE_ALLOWED_MCP_TOOLS.size)
})

// Mutating / executing / delegating tools deny.
test('review lane denies every write, exec, and delegate tool', () => {
  const denied = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'BashOutput', 'KillShell', 'Task', 'Agent', 'ExitPlanMode']
  for (const toolName of denied) {
    const d = reviewLaneToolDecision({ toolName, input: {} })
    assert.equal(d.allow, false, `${toolName} must be denied`)
    assert.match(d.reason, /read-only review lane/i)
  }
})

// Room-mutating and delivery thinkpool MCP tools deny (only the read-only ones allow).
test('review lane denies mutating thinkpool MCP tools', () => {
  const denied = [
    'mcp__thinkpool__spawn_terminal',
    'mcp__thinkpool__post_to_terminal',
    'mcp__thinkpool__post_to_session',
    'mcp__thinkpool__attach_file',
    'mcp__thinkpool__close_terminal',
    'mcp__thinkpool__open_main_terminal',
  ]
  for (const toolName of denied) {
    assert.equal(reviewLaneToolDecision({ toolName, input: {} }).allow, false, `${toolName} must be denied`)
  }
})

// Deny-by-default: an unknown tool name denies.
test('review lane denies an unknown tool by default', () => {
  const d = reviewLaneToolDecision({ toolName: 'FooBar', input: {} })
  assert.equal(d.allow, false)
})

// A write OUTSIDE the repo still denies — the allowlist is name-based, not path-based.
test('review lane denies a write to a path outside the repo', () => {
  const d = reviewLaneToolDecision({ toolName: 'Write', input: { file_path: '/Users/x/.zshrc', content: 'x' } })
  assert.equal(d.allow, false)
})

// Defensive: a missing / non-string tool name denies.
test('review lane denies a missing tool name', () => {
  assert.equal(reviewLaneToolDecision({}).allow, false)
  assert.equal(reviewLaneToolDecision({ toolName: null }).allow, false)
})

// Records saved before 0.7.524 use the removed Flow names. A saved reviewer must never
// come back writable because its role was stored under an old key.
test('a reviewer saved by an older bridge is restored read-only with its pinned target', () => {
  const snap = { taskKey: 'parent', sha: 'a'.repeat(40), cwd: '/repo' }
  assert.deepEqual(restoredReviewState({ sliceType: 'review', flowReviewSnapshots: [snap] }), { sliceType: 'review', reviewSnapshots: [snap] })
  assert.deepEqual(restoredReviewState({ sliceType: 'review', reviewSnapshots: [snap] }), { sliceType: 'review', reviewSnapshots: [snap] })
  assert.equal(restoredReviewState({ flowRole: 'reviewer' }).sliceType, 'review')
  assert.equal(restoredReviewState({ reviewSliceRoots: ['/repo'] }).sliceType, 'review')
})

test('ordinary and old worker records are not turned into reviewers', () => {
  assert.deepEqual(restoredReviewState({ sliceType: null }), { sliceType: null, reviewSnapshots: [] })
  assert.equal(restoredReviewState({ flowRole: 'builder', reviewSliceRoots: [] }).sliceType, undefined)
  assert.equal(restoredReviewState({ flowSessionId: 'f', flowRole: 'conductor' }).sliceType, undefined)
})
