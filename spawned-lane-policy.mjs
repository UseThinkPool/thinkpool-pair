// thinkpool — spawned-lane card policy.
//
// Any lane with entry.spawnedBy set (a spawn_terminal worker, or a review lane on
// any runtime — Claude, Hermes, OpenCode, Antigravity, Codex) must NEVER raise a
// room permission card or question card. A spawned lane is the autonomous
// execution unit: it proceeds on the least-invasive reversible default, states the
// assumption, and reports any genuinely open question in its FINAL reply. Only
// TOP-LEVEL terminals (no spawnedBy) keep the room's card surfaces.
//
// Why this is a separate, central gate: every runtime routes its permission and
// question requests through the ONE bridge callback (requestRoomDecision in
// bridge.mjs). A review lane runs in bypassPermissions mode, and a spawned worker
// is pinned to bypassPermissions — so the runtime's own "bypass means bypass"
// short-circuits (crossPostNeedsCard, autoAllow) would silently auto-allow a
// cross-post or never offer a card. Short-circuiting HERE, before any room call or
// card, is the single authority that keeps every spawned lane card-free.
//
// Pure decision function, no side effects. Callers resolve { decision, reason } to
// their runtime's own decision string. The catastrophic-command guards
// (catastrophicPreToolHookDecision / inspectCatastrophicTool) run in each session
// BEFORE requestPermission and stay authoritative — this gate never weakens them.

import { reviewLaneToolDecision } from './review-lane-policy.mjs'

// A spawned lane cannot ask the room: it chooses a reversible default and reports
// the open question in its final reply instead.
export const WORKER_QUESTION_REASON =
  'You are a worker lane: you cannot ask the room. Choose the least-invasive reversible default, state the assumption, and continue, or report the open question in your final reply.'

// A spawned lane reports to its parent/room in its final reply; it does not
// cross-post into another lane or room.
export const WORKER_CROSSPOST_REASON =
  'Worker lanes report in their final reply; cross-posting is disabled.'

// Cross-post tool names, with and without the thinkpool MCP namespace. ACP
// runtimes may surface the bare name or an mcp-namespaced name/title.
const CROSSPOST_TOOLS = new Set(['post_to_terminal', 'post_to_session'])

export const isCrossPostTool = (toolName) => {
  const name = String(toolName || '')
  return CROSSPOST_TOOLS.has(name) || CROSSPOST_TOOLS.has(name.replace(/^mcp__thinkpool__/, ''))
}

// A question request is any AskUserQuestion call, an 'ask'-risk request, or a
// request that carries a non-empty questions payload — spanning Claude's
// AskUserQuestion, Hermes' request_user_input, and Codex's requestUserInput.
export const isQuestionRequest = (req = {}) =>
  req?.toolName === 'AskUserQuestion' ||
  req?.risk === 'ask' ||
  (Array.isArray(req?.questions) && req.questions.length > 0)

/**
 * Decide how a SPAWNED lane resolves a permission/question request.
 *
 * @param {object} opts
 * @param {object} [opts.req]        The permission/question request (toolName, risk, questions, input).
 * @param {string|null} [opts.sliceType]  The lane's slice type ('review' → read-only allowlist).
 * @returns {{ decision: 'allow' | 'deny', reason: string }}
 */
export function spawnedLaneDecision ({ req = {}, sliceType = null } = {}) {
  // (1) Questions: a spawned lane never asks the room.
  if (isQuestionRequest(req)) return { decision: 'deny', reason: WORKER_QUESTION_REASON }
  // (2) Cross-posts: a spawned lane reports in its final reply instead.
  if (isCrossPostTool(req?.toolName)) return { decision: 'deny', reason: WORKER_CROSSPOST_REASON }
  // (3) A review lane is read-only: the review-lane allowlist is the sole authority.
  //     Deny-by-default, so an unknown ACP title or mcp__thinkpool__* name denies.
  if (sliceType === 'review') {
    const verdict = reviewLaneToolDecision({ toolName: req?.toolName, input: req?.input })
    return { decision: verdict.allow ? 'allow' : 'deny', reason: verdict.reason }
  }
  // (4) Otherwise a worker: no card (matches the lane's bypassPermissions autonomy).
  return { decision: 'allow', reason: 'Spawned worker lane: no room card.' }
}

// ── Opening the first worker (2026-12-29) ─────────────────────────────────────
// A worker never asks for permission, so a terminal that does ask needs a person's
// approval before it opens one. One approval covers the terminal, across restarts.
// The card has its own tool name: spawn_terminal is tied to the retired Dispatch
// preview in the web app and in saved decisions.
export const WORKER_APPROVAL_TOOL = 'mcp__thinkpool__open_workers'
export const WORKER_DECLINED_REASON = 'Opening a worker was not approved in the room. No worker was opened. Do not retry: do the work in this terminal, or ask what to do instead.'
export const isWorkerOpenTool = (toolName) => /(?:^|[^a-z])spawn_terminal$/i.test(String(toolName || ''))

/** Resolve to 'allow' or 'deny'. Workers opened at the same moment share one card. */
export function approveWorkers (entry, { input = {}, raise, onApproved } = {}) {
  if (entry.mode === 'bypassPermissions' || entry.workersApproved === true) return Promise.resolve('allow')
  entry.workerApproval ||= (async () => {
    let decision = 'deny'
    try {
      decision = await raise({
        toolName: WORKER_APPROVAL_TOOL,
        input: { name: String(input?.name || '').slice(0, 80), task: String(input?.task || '').slice(0, 400) },
        risk: 'high',
      })
    } catch { /* a broken card path denies */ }
    if (decision !== 'allow' && decision !== 'always') return 'deny'
    // Switching to bypass clears open cards as allowed. That is not this approval.
    if (entry.mode !== 'bypassPermissions') { entry.workersApproved = true; onApproved?.() }
    return 'allow'
  })().finally(() => { entry.workerApproval = null })
  return entry.workerApproval
}
