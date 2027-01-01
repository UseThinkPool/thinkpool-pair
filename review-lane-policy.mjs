// thinkpool — Claude review-lane read-only allowlist.
//
// A Claude review lane (spawn_terminal sliceType:'review' on the claude runtime) runs in
// bypassPermissions mode so it never raises a permission card. That mode alone would let it
// do anything, so this deny-by-default allowlist — enforced in the PreToolUse hook — is the
// SOLE authority on the lane's toolset. Plan mode is no longer the read-only protection.
//
// Pure decision function with no side effects: given a tool call, return whether the review
// lane may run it. Deny-by-default: any tool name not explicitly allowlisted is denied, so an
// unknown or future tool can never silently become writable/executable inside a review lane.
//
// The allowlist is name-based, not path-based: a review lane must be read-only EVERYWHERE,
// not just inside the reviewed folder.

// Non-mutating Claude Code tools. A review lane reads and searches; it never writes or runs.
export const REVIEW_LANE_ALLOWED_TOOLS = new Set([
  'Read', 'Grep', 'Glob', 'LS',
  'WebFetch', 'WebSearch',
  'TodoWrite',
  'ToolSearch', // only LOADS tool schemas; it cannot invoke the tools it finds
])

// thinkpool MCP tools a review lane may call, by EXACT namespaced name.
// read_review_file / run_review_check are the reviewer's pinned-source + check surface;
// the rest are read-only room/context reads. Every other mcp__* tool is denied.
export const REVIEW_LANE_ALLOWED_MCP_TOOLS = new Set([
  'mcp__thinkpool__read_review_file',
  'mcp__thinkpool__run_review_check',
  'mcp__thinkpool__read_terminal',
  'mcp__thinkpool__project_intelligence',
  'mcp__thinkpool__search_past_work',
  'mcp__thinkpool__read_mcp_flight_recorder',
])

const DENY_REASON = "This is a read-only review lane. You cannot write, edit, run Bash, or modify anything. Report your findings in your reply, and use run_review_check for any checks."

/**
 * Decide whether a review lane may run a tool call.
 *
 * @param {object} opts
 * @param {string} opts.toolName  Tool name ('Read', 'Bash', 'mcp__thinkpool__read_review_file', …).
 * @param {object} [opts.input]   Tool input (unused by the name-based allowlist; kept for parity).
 * @returns {{ allow: boolean, reason: string }}
 */
export function reviewLaneToolDecision ({ toolName, input: _input = {} } = {}) {
  const name = typeof toolName === 'string' ? toolName : ''
  if (REVIEW_LANE_ALLOWED_TOOLS.has(name) || REVIEW_LANE_ALLOWED_MCP_TOOLS.has(name)) {
    return { allow: true, reason: `${name} is allowed in a read-only review lane (no permission card).` }
  }
  return { allow: false, reason: DENY_REASON }
}

/**
 * Review identity for a lane restored from disk. Records written before 0.7.524 use the
 * removed Flow names (flowRole, reviewSliceRoots, flowReviewSnapshots). A saved reviewer
 * must come back read-only whichever names it was saved under.
 */
export function restoredReviewState (rec = {}) {
  const snapshots = Array.isArray(rec.reviewSnapshots) ? rec.reviewSnapshots : rec.flowReviewSnapshots
  const wasReviewer = rec.sliceType === 'review' || rec.flowRole === 'reviewer' || rec.reviewSliceRoots?.length > 0
  return {
    sliceType: wasReviewer ? 'review' : rec.sliceType,
    reviewSnapshots: Array.isArray(snapshots) ? snapshots : [],
  }
}
