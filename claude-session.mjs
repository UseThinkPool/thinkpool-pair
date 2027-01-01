/* ─────────────────────────────────────────────────────────────
   claude-session.mjs — a structured, interactive Claude Code session
   for the thinkpool bridge. Wraps @anthropic-ai/claude-agent-sdk:
   one long-lived streaming-input query() per terminal, structured
   events out, user turns + abort in, and a PreToolUse permission gate
   that classifies each tool call's risk and round-trips the decision
   to the room (the risk-tiered permission card).

   This replaces the PTY byte relay for Claude Code only. Other CLIs
   keep the node-pty path in bridge.mjs. Auth is the HOST's own Claude
   Code login (Keychain / API key) — no thinkpool credential involved.
   Spec: docs/specs/2026-06-11-code-structured-reader.md
   ───────────────────────────────────────────────────────────── */

import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { sanitizeSession } from './transcript-sanitize.mjs'
import { pickResumeSessionId } from './resume-session.mjs'
import { personalQueryOptions, personalTurnReminder } from './personal-terminal.mjs'
import { personalityText } from './personal-profile.mjs'
import { reviewGatePreToolDecision } from './review-gate.mjs'
import { reviewLaneToolDecision } from './review-lane-policy.mjs'
import { crossPostNeedsCard } from './cross-terminal.mjs'
import { WORKER_CROSSPOST_REASON, WORKER_DECLINED_REASON, WORKER_QUESTION_REASON } from './spawned-lane-policy.mjs'
import { contextUsageFromSdk } from './context-windows.mjs'
import { normalizeClaudeCommandCatalog } from './claude-command-catalog.mjs'
import { evidenceForToolResult } from './evidence-citations.mjs'
import { THINKPOOL_RUNTIME_TURN_REMINDER, buildThinkPoolTurnGuidance, createRoomContextSelector, normalizeThinkPoolTurnCause, usesFullThinkPoolReminder } from './thinkpool-room-prompt.mjs'
import { stallDecision, stallEvent, isCompactTurn } from './turn-stall.mjs'
import { createSameTargetResilienceController, formatResilienceTrace } from './provider-resilience.mjs'
import { catastrophicPreToolHookDecision } from './catastrophic-command-guard.mjs'
import { touchesLearnedSkillStore } from './learned-skills.mjs'
import { AUTOMATION_MUTATION_MCP_TOOLS, AUTOMATION_READ_MCP_TOOLS } from './code-automations.mjs'
import { createCumulativeEventRelay } from './cumulative-event-relay.mjs'
import { claudeImageBlocks } from './claude-images.mjs'
import { isDestructiveCommand } from './command-risk.mjs'
import { claudeRateLimitLine, claudeApiRetryStatus } from './claude-limits.mjs'

// Stall recovery after the turn produced output must never replay the person's
// prompt: tools may already have run. Mirror Codex's safe continuation instead.
export const CLAUDE_STALL_CONTINUATION_PROMPT = [
  'The previous model call stopped responding and was restarted on a fresh connection.',
  'Continue the same person-authored task from the current conversation and workspace state.',
  'First inspect the current workspace state and any partial work.',
  'Do not repeat commands, edits, external writes, messages, pushes, deployments, or other actions that may already have completed.',
  'Finish only the remaining work, verify the result, and report any uncertainty.',
].join(' ')

// The caret-pulled SDK's real version (^0.3.x auto-upgrades on restart). Resolved
// once at import by walking up from the package entry to its own package.json.
const req = createRequire(import.meta.url)

// The one-shot below loads NO settings (settingSources: []), so a login that lives
// in ~/.claude/settings.json `env.CLAUDE_CODE_OAUTH_TOKEN` (a `claude setup-token`
// token) never reached it. The CLI then fell back to a stale keychain OAuth login and
// failed "OAuth session expired" while full lanes, which load user settings, worked.
// Carry over ONLY that token, and only when the caller's env brings no auth of its
// own (a custom provider's base URL/key must never be overridden or mixed).
export function withUserClaudeLogin(env) {
  const base = env || process.env
  if (base.CLAUDE_CODE_OAUTH_TOKEN || base.ANTHROPIC_API_KEY || base.ANTHROPIC_AUTH_TOKEN || base.ANTHROPIC_BASE_URL) return env
  try {
    const dir = base.CLAUDE_CONFIG_DIR || join(base.HOME || homedir(), '.claude')
    const token = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))?.env?.CLAUDE_CODE_OAUTH_TOKEN
    if (typeof token === 'string' && token.trim()) return { ...base, CLAUDE_CODE_OAUTH_TOKEN: token.trim() }
  } catch { /* no user settings, or unreadable: keep the caller's env */ }
  return env
}

// The Haiku composer-prefill runs only on the built-in Anthropic path AND only when the
// host opted in (TP_HAIKU_SUGGEST=1). Off by default: it is a model call thinkpool makes
// on the person's plan after every reply, with a prompt they never wrote.
export function haikuSuggestAllowed({ provider, env = process.env } = {}) {
  return (!provider || provider === 'anthropic') && env?.TP_HAIKU_SUGGEST === '1'
}

// Shared raw one-shot for tiny bridge-owned inference jobs. No settings, skills,
// MCP servers, or repo instructions are loaded; callers provide the model + prompt.
export async function claudeOneShot({ prompt, model = 'claude-haiku-4-5', cwd, env, timeoutMs = 8000 } = {}) {
  const abortController = new AbortController()
  const timer = setTimeout(() => { try { abortController.abort() } catch { /* noop */ } }, timeoutMs)
  try {
    const result = query({
      prompt,
      options: {
        model,
        ...(cwd ? { cwd } : {}),
        env: withUserClaudeLogin(env),
        maxTurns: 1,
        permissionMode: 'bypassPermissions',
        settingSources: [],
        strictMcpConfig: true,
        mcpServers: {},
        abortController,
      },
    })
    let out = ''
    for await (const message of result) {
      // The SDK reports auth/billing/rate-limit failures as a synthetic assistant
      // message whose text IS the error ("Failed to authenticate: OAuth session
      // expired…"), flagged by `error`. Collecting that text leaked it into the
      // composer as a "suggested" reply and into cleaned Briefs. Fail instead.
      if (message.type === 'assistant' && message.error) throw new Error(`claude one-shot failed: ${message.error}`)
      if (message.type === 'assistant') {
        for (const block of (message.message?.content || [])) if (block.type === 'text') out += block.text
      }
      if (message.type === 'result') {
        if (message.is_error) throw new Error(`claude one-shot failed: ${message.subtype || 'error'}`)
        break
      }
    }
    return out.trim()
  } finally { clearTimeout(timer) }
}

// Named in the [SDK-REGRESSION] guard below so a silent gate-change is attributable.
const SDK_VERSION = (() => {
  try {
    let d = dirname(req.resolve('@anthropic-ai/claude-agent-sdk'))
    for (let i = 0; i < 8; i++) {
      try { const p = JSON.parse(readFileSync(join(d, 'package.json'), 'utf8')); if (p.name === '@anthropic-ai/claude-agent-sdk') return p.version } catch { /* keep walking */ }
      const up = dirname(d); if (up === d) break; d = up
    }
  } catch { /* unresolved */ }
  return 'unknown'
})()

// ── risk classification — the accent/danger tier of the permission card ──
// low (read-only) · medium (writes/runs) · network (leaves the machine) ·
// high (destructive, deny-first). See the permission spec + mockups.
// What counts as destructive lives in command-risk.mjs, shared with Codex.
// TodoWrite only updates the agent's visible checklist (no filesystem or host
// effect), so it never needs a card. Carding it in default mode stalled every
// planned turn on a phone tap that Codex lanes never ask for.
const READONLY_TOOLS = new Set(['Read', 'Grep', 'Glob', 'NotebookRead', 'TodoRead', 'LS', 'TodoWrite'])
// thinkpool room tools that only read bounded, bridge-filtered state. Access
// control (Brief ownership, room scope) is enforced bridge-side by each handler.
export const READONLY_THINKPOOL_TOOLS = new Set([
  'search_past_work', 'list_briefs', 'search_briefs', 'read_brief', 'read_profile',
  'read_mcp_flight_recorder', 'project_intelligence', 'read_review_file',
])
// Owner-verified profile tools that never leave the owner's own account and are
// shown in the room: update_profile applies a direct item edit (explicit owner
// request, undoable with /undo); propose_profile only records a pending
// offer for the owner to confirm on a Remember this? card and writes nothing.
// Both are low risk and raise no permission card.
export const UNDOABLE_OWNER_THINKPOOL_TOOLS = new Set(['update_profile', 'propose_profile'])
const NETWORK_TOOLS = new Set(['WebFetch', 'WebSearch'])
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

export function classifyRisk(toolName, input) {
  const automationTool = String(toolName || '').replace(/^mcp__thinkpool__/, '')
  if (AUTOMATION_READ_MCP_TOOLS.includes(automationTool)) return 'low'
  if (String(toolName || '').startsWith('mcp__thinkpool__') && READONLY_THINKPOOL_TOOLS.has(automationTool)) return 'low'
  if (String(toolName || '').startsWith('mcp__thinkpool__') && UNDOABLE_OWNER_THINKPOOL_TOOLS.has(automationTool)) return 'low'
  if (automationTool === 'delete_automation') return 'high'
  if (AUTOMATION_MUTATION_MCP_TOOLS.includes(automationTool)) return 'medium'
  if (toolName === 'Bash') {
    const cmd = (input && (input.command ?? input.cmd)) || ''
    return isDestructiveCommand(cmd) ? 'high' : 'medium'
  }
  if (READONLY_TOOLS.has(toolName)) return 'low'
  if (NETWORK_TOOLS.has(toolName)) return 'network'
  if (WRITE_TOOLS.has(toolName)) return 'medium'
  // Unknown / MCP / Task tools: treat as medium (asks, amber) rather than
  // silently allowing — safer default for a remote-driven agent.
  return 'medium'
}

// ── safe-doc writes — auto-allow regardless of permission mode ──
// The repo MANDATES end-of-session writes (devlogs under .claude/SESSIONS/, and
// CLAUDE.md updates). They're append-only documentation with no runtime blast
// radius. Carding them in `default` mode dead-ended a phone-driven paired session
// (2026-06-15 SESSIONS-gate: every write threw a room card, deny-default + the
// "do not retry" deny-reason made Claude abandon the write and re-explain). These
// paths skip the card always; Bash/network/destructive/other writes are unchanged.
// Spec: docs/specs/2026-06-15-paired-permission-safe-doc-writes.md.
// Only inside the terminal's own project folder (2026-12-29): a CLAUDE.md elsewhere
// instructs agents in other projects, so that write asks like any other. Links and '..'
// are resolved first, and a terminal opened in the home folder (or above it) has no
// project folder to trust.
const SAFE_DOC_RE = /(^|\/)\.claude\/SESSIONS\/|(^|\/)CLAUDE\.md$/
// The real location a write to `file` lands on, or null when that cannot be known.
function realWriteTarget(file) {
  const missing = []
  for (let at = file; ; at = dirname(at)) {
    let exists = false
    try { lstatSync(at); exists = true } catch { /* not created yet */ }
    if (exists) { try { return join(realpathSync(at), ...missing) } catch { return null } }   // a broken link
    if (dirname(at) === at) return null
    missing.unshift(basename(at))
  }
}
export function isSafeDocWrite(toolName, input, cwd) {
  if (!WRITE_TOOLS.has(toolName) || !cwd) return false
  const p = (input && (input.file_path || input.notebook_path)) || ''
  if (typeof p !== 'string' || !p) return false
  const root = realWriteTarget(resolve(cwd))
  const target = realWriteTarget(resolve(cwd, p))
  const home = realWriteTarget(resolve(homedir()))
  if (!root || !target || !home) return false
  const inside = (parent, child) => { const rel = relative(parent, child); return !rel || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) }
  if (inside(root, home) || !inside(root, target)) return false
  return SAFE_DOC_RE.test(relative(root, target).split(sep).join('/'))
}

// The full auto-allow decision (exported for the contract test, so the policy
// can't drift away from docs/specs/2026-06-15-paired-permission-safe-doc-writes.md).
// Mirrors the PreToolUse policy: reads always; bypass mode always; acceptEdits for
// non-high writes; mandated safe-doc writes always; per tool:risk "always allow".
export function autoAllow({ toolName, input, mode = 'default', alwaysAllow = new Set(), cwd }) {
  const risk = classifyRisk(toolName, input)
  return (
    risk === 'low' ||
    mode === 'bypassPermissions' ||
    (mode === 'acceptEdits' && WRITE_TOOLS.has(toolName) && risk !== 'high') ||
    isSafeDocWrite(toolName, input, cwd) ||
    alwaysAllow.has(`${toolName}:${risk}`)
  )
}

// AskUserQuestion answer path — pure mapping from the room's requestPermission
// result to the PreToolUse decision fed back to the model. The card handler
// denies (PreToolUse can't inject a tool_result) and puts the human's pick in
// the deny reason, which IS what the model receives. Exported so the feedback
// contract is locked in a unit test (mock requestPermission → this output).
// `decision` is the requestPermission return: either the legacy 'answer:<pick>'
// string or { decision, responder } from the durable room control. Anything else
// (including '' / dismissal / a broken path) is treated as "no selection".
export function askUserQuestionHookOutput(decision) {
  const rawDecision = decision && typeof decision === 'object' ? decision.decision : decision
  const ans = (typeof rawDecision === 'string' && rawDecision.startsWith('answer:')) ? rawDecision.slice(7) : ''
  const responder = decision && typeof decision === 'object' ? decision.responder : null
  const answeredBy = typeof responder?.name === 'string' && responder.name.trim()
    ? responder.name.trim()
    : typeof responder?.id === 'string' && responder.id
      ? `room member ${responder.id}`
      : 'The user'
  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: ans
        ? `${answeredBy} answered in the thinkpool room — ${ans}. Treat this as their selection and continue; do not call AskUserQuestion again for the same question.`
        : 'The user dismissed the question in the thinkpool room without selecting. Ask in plain prose, or proceed with a sensible default.',
    },
  }
}

// Regression guard for the AskUserQuestion gate. SDK 0.3.173 enabled the tool
// unconditionally; a later bump in the 0.3.185→0.3.204 window flipped it to require
// a `canUseTool` callback, and the ^0.3.x caret silently killed the feature on a
// routine restart (2026-07-08). The bridge DOES pass canUseTool, so the SDK's init
// `tools[]` MUST advertise AskUserQuestion — checked against the real init message
// the live session already receives (no boot-time probe: cold-CLI init is flaky).
// If the message carries a tools[] that lacks AskUserQuestion → return the loud
// [SDK-REGRESSION] reason (logged + surfaced in the room). If it carries no tools[]
// (older/other SDK message shape) → fail OPEN (null), never a false alarm. Pure +
// exported so both branches are locked by a unit test.
export function askUserQuestionRegression(tools, version) {
  if (!Array.isArray(tools)) return null
  if (tools.includes('AskUserQuestion')) return null
  return `[SDK-REGRESSION] agent SDK v${version || 'unknown'} init tools[] is missing 'AskUserQuestion' — the multiple-choice question card is disabled. A caret SDK bump likely changed the canUseTool gate; pin a known-good SDK in bridge/package.json + republish.`
}

// ── input stream — a generator we keep open and feed turns into ──
function makeInputStream() {
  const queue = []
  let wake = null
  let ended = false
  async function* gen() {
    while (!ended) {
      if (queue.length) { yield queue.shift(); continue }
      await new Promise((r) => { wake = r })
    }
  }
  return {
    stream: gen(),
    push(content) {
      if (ended) return false      // session ended — caller (sendTurn) can surface this
      queue.push({ type: 'user', message: { role: 'user', content } })
      if (wake) { wake(); wake = null }
      return true
    },
    end() { ended = true; if (wake) { wake(); wake = null } },
  }
}

import { applyThinkingDisplay } from './thinking-display.mjs'
import { backgroundWorkHolds } from './update-gate.mjs'

// Simplify SDK assistant content blocks to a stable wire shape.
const simplifyBlocks = (blocks = []) => blocks.map((b) => {
  if (b.type === 'text') return { type: 'text', text: b.text }
  if (b.type === 'thinking') return { type: 'thinking', text: b.thinking || '', reasoningKind: 'thought' }
  if (b.type === 'tool_use') return { type: 'tool_use', id: b.id, name: b.name, input: b.input }
  return { type: b.type }
}).filter(Boolean)

const CLAUDE_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])
// Project the SDK's supportedModels() into the room's model-catalog shape, keeping
// the per-model capability truth (effort levels, fast mode) that the picker needs.
// `efforts: []` means the model takes no effort setting; absent means unknown.
export function projectClaudeModels(ms) {
  return (Array.isArray(ms) ? ms : []).map((x) => {
    // Haiku 4.5 arrives with neither supportsEffort nor a level list: it takes no effort.
    const efforts = Array.isArray(x?.supportedEffortLevels)
      ? x.supportedEffortLevels.filter((e) => CLAUDE_EFFORTS.has(e))
      : x?.supportsEffort === true ? null : []
    return {
      value: x?.value,
      displayName: x?.displayName,
      description: x?.description,
      ...(efforts ? { efforts } : {}),
      ...(typeof x?.supportsFastMode === 'boolean' ? { serviceTiers: x.supportsFastMode ? ['default', 'fast'] : ['default'] } : {}),
    }
  }).filter((x) => x.value)
}

/**
 * Start a structured Claude Code session.
 *
 * @param {object}   o
 * @param {string=}  o.cwd               working directory for the agent
 * @param {string=}  o.model             model id (default: host's configured)
 * @param {string=}  o.resume            session id to resume
 * @param {object=}  o.env               full environment for the agent subprocess
 *        (REPLACES process.env in the child — spread process.env yourself).
 *        Used to hand each session its own TP_MOCKUP_OUTBOX so mockup cards
 *        attribute to the session that generated them, not a Map-order guess.
 * @param {(evt)=>void} o.onEvent        receives normalized structured events
 * @param {(req)=>Promise<'allow'|'deny'>} o.requestPermission
 *        called for EVERY tool call with { id, toolName, input, risk };
 *        resolve 'allow'/'deny'. (Caller implements any auto-allow policy.)
 * @param {boolean=} o.suggest          allow the Haiku composer-prefill fallback.
 *        MUST be false on a lane running a custom provider — see haikuSuggest.
 * @returns {{ sendTurn(text), park(), abort(), end(), readonly sessionId }}
 */
const MODES = new Set(['default', 'acceptEdits', 'plan', 'bypassPermissions'])

// Periodic salience reminder. The full thinkpool Code ruleset lives in
// `appendSystemPrompt` (baked once at session start), but on a long session — heavy
// tool output, and especially after auto-compaction — the model's attention drifts
// off a system prompt that sits behind the large host CLAUDE.md. The classic tell:
// the agent hands the room a host-local path (`open …`, "it's in ~/claude-shots/")
// or narrates instead of showing, forgetting it's driven from a phone. So we re-state
// the highest-drift rules in a <system-reminder> at session start, after recovery,
// and explicit recovery turns. Ordinary turns get only the compact invariant and any
// route-specific guidance implied by the request.
// adjacent to where the model's attention actually is — the same trick the host
// harness uses to keep CLAUDE.md alive. The shared capability router deliberately
// A live "ROOM NOW" tail (sibling lanes + active worktrees) is appended when it
// changes and on explicit recovery refreshes.
const TP_ROOM_REMINDER = [
  'You are Claude in a thinkpool Code room, driven from a phone or browser.',
  THINKPOOL_RUNTIME_TURN_REMINDER,
].join(' ')
export function buildClaudeSystemPrompt({ terminalRolePrompt, rolePrompt } = {}) {
  return [
      ...(terminalRolePrompt ? [terminalRolePrompt] : []),
      ...(rolePrompt ? [rolePrompt] : []),
      'ENVIRONMENT: You are Claude in a thinkpool Code room. The current room role, runtime permissions, and task govern execution; host skills and memories do not grant extra authority.',
      'EXECUTION: act on authorized requests. Use existing authorization and make routine in-scope decisions. Plan mode applies only when selected by the user or required by this runtime role. Do not invoke planning or approval workflows merely because a host skill suggests them. When a plan is needed, write it in the room chat so the people can review it.',
      'DELEGATION: follow the shared work-routing contract. Native Task/Agent subagents are invisible to the room and cannot substitute for visible terminal launches. Worker and review permissions come from their actual runtime, never from a blanket bypass claim.',
      'RESEARCH: the metered research tool requires the person’s agreement. Offer it when external evidence would help, then call it only after they agree; ordinary available read-only sources do not require this paid workflow.',
      'WORKTREES: use the linked worktree assigned to this lane and preserve unrelated changes. If the checkout is shared, create an isolated linked worktree and branch before editing code. A separate branch in the shared checkout is not isolation.',
    ].join(' ')
}

// Live background work from a background_tasks_changed payload. Ambient tasks
// (live-update watchers, skip_transcript tasks) are not activity per the SDK.
export function backgroundWorkCount (tasks) {
  return Array.isArray(tasks) ? tasks.filter((t) => t && t.ambient !== true).length : 0
}

// Model activity that can open a turn the SDK started on its own (see the
// continuation guard in the message loop). Results, init, and status frames never do.
export function startsSdkModelActivity (m) {
  if (!m || typeof m !== 'object') return false
  if (m.type === 'assistant' || m.type === 'stream_event') return true
  return m.type === 'system' && m.subtype === 'thinking_tokens'
}

export function startClaudeSession({ cwd, model, effort: initialEffort = 'high', resume, env, mode: initialMode = 'default', onEvent, onRateLimitSnapshot = null, requestPermission, mcpServers, crossPostGate, crossRoomPostGate, didSpawnTarget = null, terminalRolePrompt, rolePrompt, blockSubagents = false, onSubmitPlan = null, onLaneDone = null, onReviewVerdict = null, reviewGate = null, reviewLane = false, spawned = false, lazy = false, roomContext = null, suggest = true, prepareCwd = null, admitStart = null, resilienceObserver = null, resilience = null, sandbox = null, serviceTier: initialServiceTier = 'default', learnedSkillPlugins = null, learnedSkillGuard = null, personalMode = null, personality = null }) {
  // Per-turn reminder + live ROOM NOW tail. roomContext (bridge-supplied) returns the
  // room's CURRENT state — sibling lanes, active git worktrees — or null. The static
  // rules keep the agent aware of the room's FEATURES; the live tail keeps it aware of
  // the room's STATE (2026-07-02 ask: "aware at all points that it's in a thinkpool
  // Code session"). A broken snapshot must never break a turn — fail-quiet to static.
  const selectRoomContext = createRoomContextSelector(roomContext)
  // Personal terminals (personal-terminal.mjs): evaluated at each query boot and
  // each turn, so a restored or lazy lane follows the room's current setting.
  const personalNow = () => {
    try { return typeof personalMode === 'function' ? personalMode() === true : personalMode === true } catch { return false }
  }
  // The owner's stored personality (null = default), read at the same two moments.
  const personalityNow = () => { try { return typeof personality === 'function' ? personality() : personality } catch { return null } }
  let bootedPersonality = null
  let userPromptNo = 0
  let forceFullReminder = true
  const roomReminder = (text, { promptIndex = 0, forceFull = false, turnCause = null } = {}) => {
    if (personalNow()) return personalTurnReminder({ personality: personalityNow(), booted: bootedPersonality })
    const fullReminder = usesFullThinkPoolReminder({ promptIndex, forceFull, turnCause })
    const live = selectRoomContext({ force: fullReminder })
    const role = String(terminalRolePrompt || '').trim()
    const guidance = fullReminder ? TP_ROOM_REMINDER : buildThinkPoolTurnGuidance({ text, promptIndex, forceFull, turnCause })
    return `<system-reminder>\n${fullReminder && role ? `${role}\n\n` : ''}${guidance}${live ? `\n\n${live}` : ''}\n</system-reminder>`
  }
  const ac = new AbortController()
  let input = makeInputStream()   // `let`: auto-restart swaps in a fresh stream
  let sessionId = resume || null
  // persistedSessionId — the newest session id we KNOW is written to disk (the resume we
  // were handed, then advanced on each successful result). A model-switch re-create must
  // resume THIS, never the live `sessionId`: a resumed query can fork to a fresh session id
  // that isn't persisted until a turn completes, so re-creating on it fails with
  // "No conversation found" (Max 2026-07-02). This is always a resumable id.
  let persistedSessionId = resume || null
  // The id a re-create should resume: persistedSessionId, else the LIVE id when its
  // transcript is on disk. A lane whose only turn was aborted has no persisted id, and
  // re-creating with NO resume threw the whole conversation away (2026-09-30). See
  // resume-session.mjs for the full rule + the 2026-07-02 fork invariant it keeps.
  const resumableSessionId = () => pickResumeSessionId({ persistedSessionId, sessionId, cwd: cwd || process.cwd() })
  let lastTurnText = null   // the most recent turn text, so a bad-resume recovery can re-deliver it
  let lastTurnCause = null  // trusted bridge provenance, never inferred from prompt text
  let lastTurnReminder = null
  let lastTurnBlocks = null // exact current prompt blocks; same-target retry must replay byte-for-byte
  let closed = false
  // Lazy boot (2026-07-02): a RESTORED-IDLE terminal returns a full session object but
  // defers the expensive query() cold-start (MCP + settingSources, ~50s each) until its
  // FIRST turn — so a bridge restart restores every tab's transcript instantly and only
  // the terminals a person actually uses pay the boot. Mid-turn terminals boot eagerly
  // (lazy:false) so auto-resume still works.
  let started = false
  // Cold-start measurement (2026-06-21, spec 2026-06-21-code-session-deploy-stability):
  // stamp when the open begins so we can log spawn→ready (the SDK's first `init`
  // system message — when the terminal becomes usable). New room terminals "take a
  // long time"; settingSources:['user','project','local'] boots every host MCP
  // server + SessionStart hook + plugin before init. This is the A-side baseline;
  // open a terminal with TP_MCP_STRICT=1 (below) for the B-side to isolate MCP's share.
  // A lazy lane may sit unopened for hours. Start the latency clock when query() really
  // launches, not when the lightweight tab/session wrapper is created.
  let spawnT0 = null
  let readyLogged = false
  let modelsSent = false   // one-shot: emit the SDK's supported-model list on first init
  let sdkToolsChecked = false   // one-shot: run the AskUserQuestion regression guard on the first init carrying tools[]
  let q = null            // the live Query — control requests (interrupt /
                          // setPermissionMode) route through it once streaming.
  // The session is CREATED in the caller's chosen mode (not hard-coded default):
  // a bypass session must start in bypass so the agent never enters plan mode and
  // never throws an ExitPlanMode card. Falls back to 'default' for unknown values.
  let mode = MODES.has(initialMode) ? initialMode : 'default'  // mirrors ⇧⇥ cycle
  const alwaysAllow = new Set()  // tool:risk signatures the user chose "don't ask again" for
  const toolStart = new Map()     // tool_use id → source metadata for duration/evidence
  const effortLevels = new Set(['low', 'medium', 'high', 'xhigh', 'max'])
  let effort = effortLevels.has(initialEffort) ? initialEffort : 'high'
  // Live token count for the thinking indicator — mirrors Claude Code's
  // "↓ N tokens": the turn's billed OUTPUT tokens (thinking is billed as
  // output, so this is the full count, not just the reasoning estimate). A
  // tool-using turn emits several assistant messages; message_delta carries
  // the running output_tokens for the CURRENT message, so we fold finished
  // messages into turnBaseOut and add the live message's count on top. Reset
  // per turn on `result`.
  let turnBaseOut = 0             // output tokens from completed messages this turn
  let curMsgOut = 0               // latest output_tokens for the in-flight message
  let curModel = model || null    // latest model id seen (init/system + ctx); stamped on
                                  // the result event so the bridge can attribute BYOK Code
                                  // spend per-model (record_code_usage → chat_usage).
  // A model switch on a RESUMED session can't be done live — q.setModel() RESOLVES without
  // error but is a silent no-op there (the turn keeps running the old model). So a switch is
  // applied by RE-CREATING the query resuming the same session on the new model (which
  // query({resume, model}) honours). Root of Max's 2026-07-02 "reverts to Opus at start of
  // turn": every terminal is a resumed session after a restart, so live setModel did nothing.
  // qAc = the CURRENT query's own AbortController (child of the session `ac`) so the
  // switch can kill JUST this query without ending the session; qDone resolves when the
  // current runQuery loop has fully exited (its process dead) so the re-create doesn't
  // race the old process on the session file lock (proven necessary 2026-07-02).
  // pendingSwitch defers a mid-turn switch until the active turn finishes.
  let qAc = null
  let qDoneResolve = null
  let qDone = Promise.resolve()
  let pendingSwitch = false
  let parking = false
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  // ── stall watchdog (C2) — stream silence ≠ done; a turn can stall (deltas pause
  // 3+ min) or abort silently with no `result`. Track turn liveness + last event
  // time; if an active turn goes quiet past STALL_MS, emit one `stalled` chrome
  // event so the room can stop showing a frozen "working" forever. Cleared on the
  // next event / `result`. Refs: TS SDK #44, claude-code #38905. The decision layer
  // (stallDecision/stallEvent, above) is pure + unit-tested; this owns the state +
  // side effects. 90s status default (2026-07-08 hardening: the 529-overload hang).
  const STALL_MS = Math.max(30000, parseInt(process.env.TP_STALL_MS, 10) || 90000)
  let turnActive = false          // true between a sent turn and its `result`
  // Live background work in this CLI process (run_in_background Bash, background
  // subagents, workflows). The SDK reports the full set on every membership change
  // (system/background_tasks_changed, REPLACE semantics); ambient watchers are not
  // activity. A restart or park kills the process and every task with it, and the
  // task's completion is what wakes the agent, so update/park gates hold for it.
  // Per-process: reset whenever the CLI (re)starts.
  let backgroundTaskCount = 0
  let backgroundSince = 0
  let lastEvtTs = Date.now()      // wall-clock of the most recent emitted event
  let stalledSent = false         // one `stalled` per stall, not a storm
  // Auto-restart (item 1) — a transient upstream stream drop (e.g. Anthropic
  // "Connection closed mid-response") used to leave the session half-dead:
  // query loop gone, turnActive stuck, later sendTurns pushed into a dead
  // stream (silent freeze). The loop now self-heals: a recoverable throw
  // re-runs query() with resume, bounded by RESTART_MAX consecutive attempts
  // (reset to 0 on every successful `result`). Exhaustion/non-recoverable →
  // closed, so sendTurn stops silently queuing.
  const RESTART_MAX = 3
  const RECOVERABLE = /connection closed|connection reset|econnreset|etimedout|socket hang up|fetch failed|network error|socket destroyed/i
  let restartCount = 0
  // Phase 0 measurement seam. The observer receives only a coarse recovery
  // reason/count; it cannot alter this session's existing retry behavior.
  const observeRecovery = (reason, detail = {}) => { try { resilienceObserver?.({ reason, restartCount, ...detail }) } catch { /* observer is strictly read-only */ } }
  // Phase 1 is opt-in and applies only to a named non-Anthropic custom target. Keep
  // disabled/built-in sessions on the established RESTART_MAX recovery path exactly.
  const resilienceEnabled = !!(resilience?.policy?.enabled && resilience?.providerId && resilience.providerId !== 'anthropic')
  let turnResilience = null
  let resilienceDeadlineTimer = null
  let resilienceRetryPending = false
  let resilienceTurnRevision = 0
  let abortPending = false
  // A dead agent process (exit, signal, expired login) must not close the lane for good: it
  // used to refuse every later message until the bridge restarted. The next message starts
  // a new process on the same conversation instead. Repeated deaths pause that for a minute.
  let deaths = []                 // times of deaths since the last successful turn
  const DEATH_PAUSE_MS = 60_000
  const diedTooOften = () => deaths.length > RESTART_MAX && Date.now() - deaths[deaths.length - 1] < DEATH_PAUSE_MS
  let disposal = null             // the dead process's cleanup; its successor waits for it
  let restartTimer = null   // the pending auto-restart backoff — cancelled by end()
  // Force-stop a true wedge (item 3): no result, no error, just silence past
  // FORCE_STOP_MS. As of the 2026-07-08 hardening we no longer just surface an error
  // and leave the hung loop in place — retryStalledTurn ABORTS the wedged SDK call (via
  // its AbortController, the same unblock path abort()/recreateForSwitch use) and
  // AUTO-RETRIES the turn ONCE, preserving the prompt. If that one retry ALSO stalls
  // past FORCE_STOP_MS, we fall back to the old behavior: force-stop + "send again".
  // stallRetried bounds it to a single auto-retry per turn (reset on each new turn /
  // settled result), so a sustained upstream outage can't thundering-herd retries.
  const FORCE_STOP_MS = Math.max(STALL_MS * 3, parseInt(process.env.TP_FORCE_STOP_MS, 10) || 300000)
  // Max effort can legitimately think for many minutes between visible events
  // (Codex parity, 8a3d5725): give it the long-reasoning ceiling instead.
  const LONG_REASONING_FORCE_STOP_MS = Math.max(FORCE_STOP_MS, parseInt(process.env.TP_LONG_REASONING_FORCE_STOP_MS, 10) || 20 * 60 * 1000)
  const forceStopMsForEffort = () => (effort === 'max' ? LONG_REASONING_FORCE_STOP_MS : FORCE_STOP_MS)
  // Did the active turn produce any assistant/tool output? Before output, the
  // exact prompt can be replayed safely; after it, only a continuation can.
  let turnHadOutput = false
  let lastOutputAt = 0
  let turnPromptAt = 0            // when the running turn's own prompt was sent
  // Mid-turn steering: the SDK folds a user message pushed during an active
  // turn into that turn at the next model call. A steer pushed after the turn's
  // last output may instead start a new SDK turn once the result lands.
  let lastSteerAt = 0
  // P0 steer latency: bridge-local instant of the most recent steer push into the
  // SDK input stream (0 = none this session). Read-only observation; never affects
  // the turn. Exposed via the lastSteerPushAt getter.
  let lastSteerPushAt = 0
  // Room messages handed to the SDK and not yet covered by a result. One turn can answer
  // several (a steer folds into the running turn), so each result names every message it
  // settled. Without that the bridge matched one message per result, and folded steers came
  // back after a restart as "may have reached the agent" (2026-12-29, lane 2ce1d179).
  // A turn that died with an error leaves its message here; the next result settles it.
  let pendingCommands = []        // { cid, at }
  const trackCommand = (options) => {
    const cid = options?.commandCid
    if (cid && !pendingCommands.some((c) => c.cid === cid)) pendingCommands.push({ cid, at: Date.now() })
  }
  // `heldAfter`: messages pushed after this instant start the next SDK turn, so keep them.
  const settleCommands = (heldAfter = Infinity) => {
    const settled = pendingCommands.filter((c) => c.at <= heldAfter).map((c) => c.cid)
    pendingCommands = pendingCommands.filter((c) => c.at > heldAfter)
    return settled
  }
  let forceStopped = false
  let stallRetried = false        // one auto-retry per turn (the abort+re-run path below)
  // A manual /compact is one long, LEGITIMATELY silent model call — not a wedge. The
  // watchdog stands down for its whole duration (stallDecision's `compacting` branch);
  // only a compaction quiet for COMPACT_FORCE_STOP_MS (20 min default) is force-stopped,
  // and never by aborting the query. Set in sendTurn, cleared on compact_boundary (the
  // compaction landed) and on any result/error (the turn settled, incl. a no-op compact).
  const COMPACT_FORCE_STOP_MS = Math.max(FORCE_STOP_MS, parseInt(process.env.TP_COMPACT_FORCE_STOP_MS, 10) || 1200000)
  let compacting = false
  // The CLI's own init slash-command list (null until the first init): lets the
  // bridge check a native command exists before invoking it headlessly.
  let nativeSlashCommands = null
  // Waiting on a HUMAN decision (permission card / plan gate / AskUserQuestion)
  // is NOT a wedge — the turn is correctly idle until the person answers. Every
  // interactive gate goes through requestPermission, so wrap it once to bump a
  // counter while a card is pending; the stall watchdog below stands down while
  // awaitingUser > 0. Without this, a slow human answer (e.g. a late
  // AskUserQuestion pick) trips FORCE_STOP_MS, the turn is force-stopped, and the
  // answer lands on a dead turn ("agent went silent … send again to resume").
  // On release, stamp lastEvtTs = now so the resumed turn isn't force-stopped on
  // the very next tick by a now-stale (minutes-old) timestamp.
  let awaitingUser = 0
  const _requestPermission = requestPermission
  requestPermission = async (req) => {
    awaitingUser++
    try { return await _requestPermission?.(req) }
    finally { awaitingUser = Math.max(0, awaitingUser - 1); lastEvtTs = Date.now() }
  }
  // Set while an interrupt is settling. q.interrupt() doesn't end the turn cleanly on this
  // SDK — it surfaces a REDUNDANT pair of terminal results (subtype `aborted` AND
  // `error_during_execution`) and re-inits the session. abort() emits the single canonical
  // aborted boundary itself; this flag tells the result handler to swallow the SDK's extra
  // teardown results so the web never sees a second turn-end. Without it, the web suppresses
  // only the first (isAbortEcho) and the second buried the flushed steer — "Stop injects the
  // queued message but nothing happens". Cleared by the first real (non-teardown) result.
  // Verified: bridge/test-steer-after-abort.mjs (Maks 2026-06-26). The teardown results
  // arrive async and can interleave with the NEXT turn (a late error_during_execution can
  // land after the steer's own output), so the window is bounded by a timer rather than
  // cleared on the next result — "all teardown has arrived" isn't observable. `success`
  // results are never swallowed, so the flushed steer's completion always surfaces.
  let interrupting = false
  let interruptingRevision = null
  let interruptTimer = null
  const INTERRUPT_SWALLOW_MS = 6000
  // ── Haiku suggestion fallback ──
  // Claude Code's own `prompt_suggestion` rarely fires in /code — the binary suppresses it
  // per-turn (cache_cold when a turn's tokens > 10k, rate_limit when throttled, first turn).
  // When it doesn't arrive shortly after `result`, we generate one ourselves with a cheap
  // one-shot Haiku call on the SAME subscription auth (no API key), fed ONLY the last
  // assistant reply (suggestions are short: "proceed" / "go with A") — fast + ~free.
  let sawSuggestion = false       // did Claude's own prompt_suggestion fire this turn?
  let lastAssistantText = ''      // most recent assistant prose — the only context the fallback needs
  let sugTimer = null             // pending fallback timer
  const SUGGEST_FALLBACK_MS = Math.max(1200, parseInt(process.env.TP_SUGGEST_FALLBACK_MS, 10) || 2500)

  // emitRaw forwards an event WITHOUT stamping lastEvtTs — used for the watchdog's OWN
  // synthetic status/error events, which are not SDK activity and must not reset the
  // silence clock (else the 5-min abort would measure from our 90s status emit, not from
  // the last real SDK event). emit() is the normal path: it stamps liveness + clears the
  // one-shot stall flag on any real event other than a `stalled` re-emit.
  // Routed through the shared cumulative relay: live assistant_stream snapshots are
  // coalesced to a readable frame rate, and any durable event flushes the pending
  // snapshot first so wire order is preserved (same relay as Codex/Hermes).
  const emitRaw = createCumulativeEventRelay((evt) => { try { onEvent?.(evt) } catch { /* never let a consumer throw into the loop */ } })
  // Latest subscription rate-limit snapshot (SDK rate_limit_event) for /usage + /credits.
  let rateLimit = null
  // Per-model capabilities from the SDK's own supportedModels() (effort levels, fast mode).
  let modelCatalog = []
  let serviceTier = initialServiceTier === 'fast' ? 'fast' : 'default'
  // Live text streaming. Claude Code emits one `assistant` message per completed
  // content block; the stream_event partials in between carry the text deltas.
  // Keyed `${messageId}:${blockIndex}` → { cid, text, messageId }.
  const textStreams = new Map()
  let streamMsgId = null
  const streamCid = (key) => `claude-stream:${sessionId || 'session'}:${key}`
  // Finalize any open shells (e.g. an interrupted turn whose block never
  // completed): persist the partial text in place so no transient row lingers.
  const finalizeOpenStreams = () => {
    for (const [key, state] of textStreams) {
      textStreams.delete(key)
      if (state.text) emit({ kind: 'assistant', blocks: [{ type: 'text', text: state.text }], parentToolUseId: null, replacesCid: state.cid })
    }
  }
  // The compaction window closes on its milestone (`compaction`) or on the turn settling
  // (`result`/`error` — covers a no-op "Not enough messages to compact" and a Stop). After
  // that the normal wedge timeline applies again.
  const emit = (evt) => { lastEvtTs = Date.now(); if (evt && evt.kind !== 'stalled') stalledSent = false; if (evt && (evt.kind === 'compaction' || evt.kind === 'result' || evt.kind === 'error')) compacting = false; emitRaw(evt) }
  // The controller only receives its own allowlisted records. Room notes are likewise
  // rendered from that projection, never from an SDK error, URL, credential, or prompt.
  const resilienceRecord = (record) => {
    try { resilience?.onRecord?.(record) } catch { /* observer is never control flow */ }
    if (record?.outcome === 'retrying' || record?.outcome === 'cap_blocked' || record?.outcome === 'circuit_open') {
      emit({ kind: 'note', text: formatResilienceTrace(record) })
    }
  }
  const clearResilienceDeadline = () => {
    if (resilienceDeadlineTimer == null) return
    try { (resilience?.clearTimer || clearTimeout)(resilienceDeadlineTimer) } catch { /* deadline cleanup is best-effort */ }
    resilienceDeadlineTimer = null
  }
  const armResilienceDeadline = () => {
    clearResilienceDeadline()
    if (!turnResilience) return
    const timeoutMs = Number(resilience?.policy?.timeoutMs)
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return
    const schedule = resilience?.setTimer || setTimeout
    resilienceDeadlineTimer = schedule(() => {
      resilienceDeadlineTimer = null
      if (closed || !turnResilience || !turnActive) return
      // This is a bridge-authored timeout classification, never a raw provider
      // error. Abort the wedged iterator, then reuse the same controller budget.
      turnResilience.failure({ message: 'timeout' })
      turnActive = false
      try { qAc?.abort() } catch { /* the disposal wait below still fails closed */ }
      retryResilientTurn()
    }, timeoutMs)
  }
  const createTurnResilience = () => {
    if (!resilienceEnabled) return null
    try {
      const controller = createSameTargetResilienceController({
        runtime: 'claude', providers: resilience.providers || [], providerId: resilience.providerId,
        model: resilience.model || opts.model || model,
        requestedModel: resilience.requestedModel || resilience.model || opts.model || model,
        policy: resilience.policy, bridgeHostId: resilience.bridgeHostId,
        circuit: resilience.circuit, capGate: resilience.capGate,
        traceId: resilience.traceId,
        turnRev: typeof resilience.turnRev === 'function' ? resilience.turnRev() : resilience.turnRev,
        onRecord: resilienceRecord,
      })
      controller.start()
      return controller
    } catch { return null }
  }
  const admitResilientSubmission = async () => {
    if (!turnResilience) return true
    let admission = null
    try { admission = await turnResilience.preflight() } catch { return false }
    return admission?.admitted === true
  }
  const stallTimer = setInterval(() => {
    const quiet = Date.now() - lastEvtTs
    const action = stallDecision({ turnActive, awaitingUser, quietMs: quiet, stallMs: STALL_MS, forceStopMs: forceStopMsForEffort(), stalledSent, stallRetried, compacting, compactForceStopMs: COMPACT_FORCE_STOP_MS })
    if (action === 'none') return
    // A tool that is still running may be mid side effect. Stop the wedged
    // transport, but never start an automatic continuation that could overlap it
    // (Codex parity). The person inspects state and continues deliberately.
    if (action === 'retry' && !turnResilience && toolStart.size > 0) {
      forceStopped = true
      stallRetried = true
      observeRecovery('stall_tool_inflight', { quietMs: quiet })
      emitRaw({ kind: 'error', recoverable: true, message: 'Claude stopped responding while a tool was still running. The connection was stopped, but no automatic continuation was started because that could overlap an uncertain side effect. Inspect the current state before continuing.' })
      retryStalledTurn(quiet, { continueTurn: false })
      return
    }
    // 'giveup' — the one auto-retry (or a hung compaction) also stalled past its
    // ceiling. Clear turnActive BEFORE emitting so listeners see the turn ended
    // (a terminal error; no result follows). The rest of the giveup handling is
    // below after the retry/status branches.
    if (action === 'giveup') {
      forceStopped = true
      turnActive = false
    }
    // ALWAYS surface — a stall is never swallowed. emitRaw so this synthetic event
    // doesn't reset the silence clock (see emitRaw above).
    const ev = action === 'retry' && turnHadOutput && !turnResilience
      ? { kind: 'error', recoverable: true, message: `model call stalled ${Math.round(quiet / 1000)}s with no response — aborting the hung call and continuing from the current state (the original prompt is not replayed)` }
      : stallEvent(action, quiet)
    if (ev) emitRaw(ev)
    if (action === 'status') { stalledSent = true; return }
    if (action === 'retry') {
      forceStopped = true
      if (turnResilience) {
        // The legacy watchdog must never create a second retry ledger. Route
        // its terminal timeout through the same controller; visible output or
        // an exhausted attempt budget makes the following preflight fail closed.
        observeRecovery('resilience_stall', { quietMs: quiet })
        turnResilience.failure({ message: 'timeout' })
        turnActive = false
        try { qAc?.abort() } catch { /* disposal is awaited by the shared retry path */ }
        retryResilientTurn()
        return
      }
      observeRecovery('stall_replay', { quietMs: quiet })
      retryStalledTurn(quiet)
      return
    }
    // 'giveup' remainder: turnActive/forceStopped were already cleared above. The
    // wedged loop is left in place; if it later throws, the catch self-heals.
  }, 5000)
  stallTimer.unref?.()

  // Apply a permission-mode change to the live SDK *outside* any hook callback.
  // setPermissionMode is a streaming control request; awaiting it from INSIDE the
  // PreToolUse hook (which the SDK is itself awaiting) jams the control channel —
  // the call throws, and when that was silently swallowed the SDK stayed in plan
  // mode, so the agent got bounced back to planning after every approved edit
  // (the "PLAN READY every turn" loop). Deferring to the next tick lets the hook
  // return first, freeing the channel. Errors are logged to the bridge, not eaten.
  const scheduleSdkMode = (next) => {
    setTimeout(() => {
      Promise.resolve(q?.setPermissionMode?.(next)).catch((e) =>
        console.error(`[claude-session] setPermissionMode(${next}) failed:`, e?.message || e))
    }, 0)
  }

  // PreToolUse — fires on EVERY tool call (the universal gate). The mode policy
  // mirrors Claude Code exactly: reads never prompt (any mode); Auto-accept
  // edits auto-approves non-destructive writes; Bash / network / destructive
  // always round-trip to the room's risk-tiered permission card.
  const preTool = async (hookInput) => {
    const toolName = hookInput.tool_name
    const toolInput = hookInput.tool_input
    // This seatbelt is intentionally above permission modes and every
    // auto-allow branch. Autonomous and bypass lanes cannot waive it.
    const catastrophicDeny = catastrophicPreToolHookDecision({ toolName, input: toolInput, cwd })
    if (catastrophicDeny) return catastrophicDeny
    // Learned skills (docs/specs/2026-10-14-learned-skills.md): only the bridge
    // writes the approval-gated store, and a lane's materialized plugin is
    // read-only. Like the seatbelt above, no permission mode waives this.
    if (learnedSkillGuard && touchesLearnedSkillStore(toolName, toolInput, { ...learnedSkillGuard, cwd })) {
      return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Learned skills are written only by the bridge after a person keeps a proposal. Use /learn and the propose_skill tool instead of editing the skill store.' } }
    }
    // The hook input carries the turn's active reasoning effort (post any
    // model downgrade) — the real signal for "thinking with <X> effort".
    // Surface it to the room when it changes; absent on models without effort.
    const lvl = hookInput.effort?.level
    if (lvl && lvl !== effort) { effort = lvl; emit({ kind: 'effort', level: effort }) }
    // CLAUDE REVIEW-LANE READ-ONLY ALLOWLIST (deny-by-default). bridge.mjs sets `reviewLane`
    // for a claude sliceType='review' lane. Such a lane runs in bypassPermissions mode so it
    // never raises a permission card — which means THIS allowlist, enforced before the auto-
    // allow path and the folder-containment reviewGate below, is the sole authority on its
    // toolset. On allow we return permissionDecision:'allow' (no card); on deny, 'deny'. Unlike
    // reviewGate (folder containment + Bash heuristics), the allowlist is name-based, so an
    // unmatched Bash or a write outside the repo is impossible. A throwing decision fails
    // CLOSED (deny), never a silent allow.
    if (reviewLane) {
      let verdict
      try { verdict = reviewLaneToolDecision({ toolName, input: toolInput }) }
      catch (e) { verdict = { allow: false, reason: `review-lane policy error — denied: ${e?.message || e}` } }
      return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: verdict.allow ? 'allow' : 'deny', permissionDecisionReason: verdict.reason } }
    }
    // S5 (slice 1b) — REVIEW-LANE WRITE-BLOCK. A review lane is ADVERSARIAL: it reads +
    // runs/tests the slice(s) it reviews and emits a verdict, but it must be STRUCTURALLY
    // unable to Edit/Write/commit the code under review (a reviewer that edits is a second
    // builder → a false PASS). `reviewGate` is set ONLY on review lanes (bridge.mjs wires it
    // to reviewGateDecision over the reviewed slices' worktree roots). It runs BEFORE the
    // normal auto-allow path, so the deny is structural even in the lane's bypassPermissions
    // mode. Read + run/test stay allowed
    // (the gate allows read-only tools + non-write Bash — the reviewer's whole method). The
    // real mitigation for Bash-quoting bypasses is worktree isolation (the review lane runs
    // in its OWN worktree, not the slice's) — guaranteed by the spawn path.
    const reviewDeny = reviewGatePreToolDecision({ reviewGate, toolName, toolInput })
    if (reviewDeny) return reviewDeny
    // With the OS sandbox on (bridge-supplied for review lanes), a reviewer's Bash can
    // write only inside its own worktree, enforced by the kernel rather than by quoting
    // heuristics. That is the Codex review-mode contract, so run/test Bash proceeds
    // without a card instead of stalling an autonomous reviewer on a phone tap.
    if (reviewGate && opts.sandbox?.enabled && opts.sandbox?.allowUnsandboxedCommands === false && toolName === 'Bash' && classifyRisk(toolName, toolInput) !== 'high') {
      return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'Auto-approved (review lane Bash inside the OS write sandbox).' } }
    }
    // thinkpool cross-terminal READ (B2) is read-only + within-room — never
    // prompt, in any mode. It still surfaces as a tool card so the room sees the peek.
    if (toolName === 'mcp__thinkpool__read_terminal') {
      return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'Auto-approved (read-only thinkpool cross-terminal read).' } }
    }
    // Bridge-owned visual QA is constrained to the lane cwd + a loopback URL
    // created by the bridge itself, so it does not need a room permission card.
    if (/^mcp__thinkpool__preview_(start|capture|inspect|stop)$/.test(toolName)) {
      return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'Auto-approved (contained bridge-owned viewport preview).' } }
    }
    // Same-room file delivery is bridge-contained: the handler accepts only a
    // real file inside this lane's workspace and uploads it to this room's
    // private attachment namespace. The action is the requested delivery, not a
    // second external publish, so it must not wedge behind another permission card.
    if (toolName === 'mcp__thinkpool__attach_file') {
      return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'Auto-approved (workspace-contained file attachment to this thinkpool room).' } }
    }
    // thinkpool cross-ROOM READ (list_sessions / read_session) is read-only. It reaches
    // the account's own other rooms on this machine (Tier 1) and the partner's rooms on
    // the pair bus (Tier 2) — both firewalled server-side (the supervisor only serves
    // owned rooms; the pair channel is RLS-gated to the two real partners), so it is the
    // same trust class as read_terminal → auto-allow. POSTING across rooms
    // (post_to_session) is NOT read-only — it gates on a card at both ends below.
    if (toolName === 'mcp__thinkpool__list_sessions' || toolName === 'mcp__thinkpool__read_session') {
      return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'Auto-approved (read-only thinkpool cross-session read — your own rooms).' } }
    }
    // thinkpool cross-terminal CLOSE (Tier C+) — closes only a lane the agent itself
    // spawned (bridge-side spawnedBy check), never a sibling's work nor the host
    // terminal. Low-risk lane management → auto-allow (surfaced as a card for visibility).
    if (toolName === 'mcp__thinkpool__close_terminal') {
      return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'Auto-approved (thinkpool cross-terminal close — only self-spawned lanes).' } }
    }
    // A spawned worker is the autonomous execution unit, so a terminal that asks for
    // permission gets one card before its first worker (spawned-lane-policy.mjs).
    // Bridge-side resolveAgentOpen pins every worker to bypassPermissions regardless
    // of parent mode or the legacy mode argument. The one-worker-tier / plan width /
    // machine / burst / TP_SPAWN_OFF caps still fail closed before the lane opens.
    if (toolName === 'mcp__thinkpool__spawn_terminal') {
      let decision = 'allow'
      if (mode !== 'bypassPermissions') {
        try { decision = await requestPermission?.({ id: randomUUID(), toolName, input: toolInput, risk: 'high' }) ?? 'deny' } catch { decision = 'deny' }
      }
      if (decision !== 'allow') return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: WORKER_DECLINED_REASON } }
      return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'Auto-approved (autonomous thinkpool worker; bounded by room caps and isolated in its own worktree).' } }
    }
    // Independent main terminals keep their requested/inherited permission mode.
    // Raising a new main terminal to bypass from a non-bypass parent still asks once.
    if (toolName === 'mcp__thinkpool__open_main_terminal') {
      const childMode = toolInput?.mode || mode   // inherit this lane's mode by default
      const escalating = childMode === 'bypassPermissions' && mode !== 'bypassPermissions'
      if (!escalating) {
        return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: `Auto-approved (open a fresh thinkpool terminal in ${childMode} mode — inherited, no escalation; bounded by room caps).` } }
      }
      let decision = 'deny'
      try { decision = await requestPermission?.({ id: randomUUID(), toolName, input: { ...toolInput, mode: childMode }, risk: 'high' }) ?? 'deny' } catch { decision = 'deny' }
      const allowed = decision === 'allow'
      return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: allowed ? 'allow' : 'deny', permissionDecisionReason: allowed ? 'Bypass terminal creation approved in the thinkpool room — the new terminal runs autonomously.' : 'Bypass terminal creation denied in the room — do not retry as bypass; open it without mode:bypassPermissions or ask what to do.' } }
    }
    // thinkpool cross-terminal POST (Tier C) WRITES into a sibling agent's lane.
    // First a bridge-side precheck (kill-switch / loop-breaker / per-turn cap) so a
    // blocked or runaway post never even raises a card. THEN the consent SCOPE
    // (crossPostNeedsCard, 2026-07-03): a post auto-allows with NO card in exactly
    // two cases — (a) this lane is in bypassPermissions (bypass means bypass), or
    // (b) this lane SPAWNED the target (parent→child orchestration; bridge-side
    // didSpawnTarget resolves the sibling + checks spawnedBy). Every OTHER post — a
    // non-owner into a lane it did not spawn, in any non-bypass mode — still round-
    // trips the 'high'-risk card (Deny / Allow-once only). This unblocks automated
    // conductor→lane orchestration (the 3-stacked-Dispatch-cards bug) WITHOUT loosening
    // the invariant: a lane can never be posted into by a non-owner without a human tap,
    // except in bypass. Cross-ROOM post_to_session (dual-consent) is untouched below.
    // Spec: docs/specs/2026-07-03-xpost-consent-scope.md.
    if (toolName === 'mcp__thinkpool__post_to_terminal') {
      const gate = crossPostGate ? crossPostGate(toolInput?.terminal) : { ok: true }
      if (!gate.ok) {
        return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: gate.reason || 'Cross-terminal post not allowed right now.' } }
      }
      // A spawned lane never cross-posts: it reports in its final reply. This
      // gates BEFORE the bypass-mode auto-allow below (a spawned lane runs in
      // bypassPermissions, which crossPostNeedsCard would otherwise auto-allow).
      if (spawned) {
        return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: WORKER_CROSSPOST_REASON } }
      }
      const spawnedByMe = didSpawnTarget ? !!didSpawnTarget(toolInput?.terminal) : false
      if (!crossPostNeedsCard({ mode, spawnedByMe })) {
        const why = mode === 'bypassPermissions'
          ? 'Auto-approved (cross-terminal post in bypassPermissions mode — bypass means bypass).'
          : 'Auto-approved (cross-terminal post into a lane you spawned — parent→child orchestration, no per-post tap).'
        return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: why } }
      }
      let decision = 'deny'
      try { decision = await requestPermission?.({ id: randomUUID(), toolName, input: toolInput, risk: 'high' }) ?? 'deny' } catch { decision = 'deny' }
      const allowed = decision === 'allow'
      return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: allowed ? 'allow' : 'deny', permissionDecisionReason: allowed ? 'Cross-terminal post approved in the thinkpool room.' : 'Cross-terminal post denied in the room — do not retry; ask what to do instead.' } }
    }
    // thinkpool cross-ROOM POST (Tier 3) WRITES into ANOTHER room's agent — possibly
    // on another person's machine. This is the SENDER-side gate (the recipient room
    // raises its OWN receipt card before anything injects — dual consent). Same shape
    // as post_to_terminal: a bridge-side precheck (kill-switch / roomHop / per-turn
    // cap) so a blocked post never raises a card, then a 'high'-risk human card here.
    if (toolName === 'mcp__thinkpool__post_to_session') {
      const gate = crossRoomPostGate ? crossRoomPostGate() : { ok: true }
      if (!gate.ok) {
        return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: gate.reason || 'Cross-room post not allowed right now.' } }
      }
      // A spawned lane never cross-posts (spawned-lane-policy.mjs).
      if (spawned) {
        return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: WORKER_CROSSPOST_REASON } }
      }
      let decision = 'deny'
      try { decision = await requestPermission?.({ id: randomUUID(), toolName, input: toolInput, risk: 'high' }) ?? 'deny' } catch { decision = 'deny' }
      const allowed = decision === 'allow'
      return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: allowed ? 'allow' : 'deny', permissionDecisionReason: allowed ? 'Cross-room post approved in the sending room — the target room will be asked to accept it.' : 'Cross-room post denied in the room — do not retry; ask what to do instead.' } }
    }
    // ── Plan approval — ExitPlanMode is how the agent presents its plan in
    // plan mode. Render a dedicated plan card (not the generic perm card) with
    // three outcomes: run (exit → default), accept (exit → acceptEdits), keep
    // (deny → stay planning). On approval we flip the SDK permission mode so
    // subsequent tools actually execute.
    if (toolName === 'ExitPlanMode') {
      // GUARANTEE: a plan card only ever appears when the room is ACTUALLY in Plan
      // mode (the user pressed ⇧⇥ → Plan). If the agent reaches ExitPlanMode while
      // the room is in any other mode (default / acceptEdits / bypassPermissions),
      // it entered plan mode on its own — the user never asked. Don't surface an
      // unsolicited "PLAN READY" card that blocks them; re-assert the room's real
      // mode and let the work proceed. This is the backstop for plan-mode leaking
      // in regardless of source (sticky localStorage, SDK default, a host-global
      // brainstorm nudge): in a thinkpool room, plan is opt-in, never imposed.
      if (mode !== 'plan') {
        scheduleSdkMode(mode)        // snap the SDK back out of plan, into the real mode
        emit({ kind: 'mode', mode }) // keep the room chip honest
        return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: `The thinkpool room is in ${mode} mode, not Plan — the user did not ask for a plan. Do NOT call ExitPlanMode; proceed and make the changes directly. Only present a plan if the user switches the room to Plan mode or explicitly asks.` } }
      }
      let choice = 'keep'
      try { choice = await requestPermission?.({ id: randomUUID(), toolName, input: toolInput, risk: 'plan', plan: toolInput?.plan || '' }) ?? 'keep' }
      catch { choice = 'keep' }
      if (choice === 'run' || choice === 'accept') {
        const next = choice === 'accept' ? 'acceptEdits' : 'default'
        mode = next            // our auto-allow gate updates immediately
        scheduleSdkMode(next)  // flip the SDK AFTER this hook returns (see above)
        emit({ kind: 'mode', mode: next })
        return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: `Plan approved in the thinkpool room — proceed (${next} mode).` } }
      }
      return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'The user chose "keep planning" in the thinkpool room. Do not exit plan mode — keep refining the plan, then call ExitPlanMode again when ready.' } }
    }
    // ── AskUserQuestion — the agent asks the user a multiple-choice question.
    // It can't run its interactive dialog headless (allowing it errors), so we
    // render the choice card in the room and feed the selection back as the tool
    // outcome. PreToolUse can't inject a tool_result, but a deny's reason IS what
    // the model receives — so we deny and put the answer in the reason.
    if (toolName === 'AskUserQuestion') {
      // A spawned lane never asks the room (spawned-lane-policy.mjs). Deny with
      // the worker reason directly, before any card — a plain 'deny' through
      // requestPermission would otherwise surface as "the user dismissed".
      if (spawned) {
        return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: WORKER_QUESTION_REASON } }
      }
      let decision = ''
      try { decision = await requestPermission?.({ id: randomUUID(), toolName, input: toolInput, risk: 'ask', questions: toolInput?.questions || [] }) ?? '' }
      catch { decision = '' }
      return askUserQuestionHookOutput(decision)
    }
    const automationTool = String(toolName || '').replace(/^mcp__thinkpool__/, '')
    if (mode === 'plan' && AUTOMATION_MUTATION_MCP_TOOLS.includes(automationTool)) {
      return { continue: true, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Plan mode can inspect Automations but cannot change them. Finish or exit the plan before retrying.' } }
    }
    const risk = classifyRisk(toolName, toolInput)
    // "Don't ask again" is keyed by tool + risk tier, so allowing medium Bash
    // never silently allows a future destructive one (high always re-asks).
    const sig = `${toolName}:${risk}`
    const safeDoc = isSafeDocWrite(toolName, toolInput, cwd || process.cwd())
    const auto = autoAllow({ toolName, input: toolInput, mode, alwaysAllow, cwd: cwd || process.cwd() })
    let decision = 'allow'
    if (!auto) {
      try {
        decision = await requestPermission?.({ id: randomUUID(), toolName, input: toolInput, risk }) ?? 'deny'
      } catch { decision = 'deny' } // a broken permission path must fail safe (deny)
      // "Allow & don't ask again" — remember the signature, then allow.
      if (decision === 'always') { alwaysAllow.add(sig); decision = 'allow' }
    }
    // On deny, permissionDecisionReason IS what the model receives as the
    // tool error — make it a real instruction, not an opaque tag.
    const denied = decision === 'deny'
    if (denied && turnResilience) turnResilience.failure({ permissionDenied: true })
    return {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: denied ? 'deny' : 'allow',
        permissionDecisionReason: denied
          ? 'Denied by the user in the thinkpool room. Do not retry this tool — ask what to do instead.'
          : auto
            ? (safeDoc ? 'Auto-approved (mandated doc write — .claude/SESSIONS/ or CLAUDE.md).' : `Auto-approved (${mode}).`)
            : 'Approved in the thinkpool room.',
      },
    }
  }

  const opts = {
    abortController: ac,
    permissionMode: mode,
    hooks: { PreToolUse: [{ hooks: [preTool] }] },
    // Enable AskUserQuestion (the agent's multiple-choice card) in EVERY mode.
    // The CLI only adds AskUserQuestion / EnterPlanMode / ExitPlanMode to a
    // session's toolset when the host declares it can service an interactive
    // permission — i.e. when a `canUseTool` callback is present. Without it the
    // tool is absent and the model gets "AskUserQuestion exists but is not
    // enabled in this context", so the room's card handler above was dead code.
    // Its PRESENCE is the whole point: in bypassPermissions this callback is
    // shadowed (never invoked — bypass auto-approves before it, per the SDK's
    // CLAUDE_SDK_CAN_USE_TOOL_SHADOWED warning), and in gated modes the
    // PreToolUse hook runs first and stays authoritative (a hook deny — which is
    // exactly how the AskUserQuestion card feeds its answer back — short-circuits
    // canUseTool). So the human-gate holds in all modes: an ask-card always waits
    // for a person via requestPermission inside the hook. This allow is a no-op
    // relative to the hook, never a second gate that could override a denial.
    canUseTool: async (_toolName, input) => ({ behavior: 'allow', updatedInput: input }),
    // Load the host's REAL Claude environment — user + project + local settings —
    // so custom slash commands (.claude/commands/*.md), CLAUDE.md and agents work
    // in the room exactly as in the user's own CLI. The Agent SDK isolates by
    // default (no filesystem settings), which is why a custom /command came back
    // "isn't available in this environment"; we opt in explicitly so it holds
    // across SDK versions. The room's PreToolUse gate still runs and stays
    // authoritative (hooks fire regardless of any loaded permission rules).
    settingSources: ['user', 'project', 'local'],
    // Approved learned skills arrive as a bridge-materialized, read-only local
    // plugin (plugin.json + validated SKILL.md only). skipMcpDiscovery keeps the
    // engine from ever reading an .mcp.json there; the bridge owns MCP.
    // Counteract host-global "plan/brainstorm before any work" nudges that ride in
    // through settingSources:'user' — notably the superpowers plugin's SessionStart
    // hook ("You MUST use brainstorming before any creative work… about to enter
    // plan mode?"). In a Code room those make the agent answer a plain "add/fix X"
    // by presenting a plan and calling ExitPlanMode, so the room shows a
    // "PLAN READY — APPROVE TO START" card the user never asked for ("always flips
    // to plan mode"). This is instruction-driven, independent of permissionMode —
    // a bypass session still planned. Bias the room session to DO the work; only
    // plan when the room is actually in Plan mode (⇧⇥) or the user explicitly asks.
    appendSystemPrompt: buildClaudeSystemPrompt({ terminalRolePrompt, rolePrompt }),
    // Needed for live thinking-token progress (SDKThinkingTokensMessage) to
    // flow during a turn. We ignore the fine-grained stream_event partials in
    // the loop; only the coarse thinking_tokens system message is surfaced.
    includePartialMessages: true,
    // Claude Code's own "predicted next prompt" — the SDK emits at most one
    // `prompt_suggestion` per turn, AFTER the `result` message, suppressed on the
    // first turn / after API errors / in plan mode, and it piggybacks the parent's
    // prompt cache (nearly free). We surface it verbatim to the room composer as a
    // ghost-text chip; nothing is generated on our side. The loop keeps iterating
    // past `result`, so the post-result suggestion is received. Global off switch:
    // CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false.
    promptSuggestions: true,
  }
  // Measurement lever (default OFF — no behavior change). TP_MCP_STRICT=1 makes the
  // room session skip booting the host's filesystem-configured MCP servers
  // (strictMcpConfig + empty mcpServers map), isolating the MCP share of cold-start
  // in the spawn→ready log below. settingSources still loads slash commands /
  // CLAUDE.md / agents either way — strict only governs MCP server sourcing. Flip
  // this to the default (or curate a slim allowlist) once the numbers justify it.
  if (process.env.TP_MCP_STRICT === '1') { opts.strictMcpConfig = true; opts.mcpServers = {} }
  // In-process thinkpool tools (B2 read_terminal) — MERGED with the host's
  // filesystem MCP (non-strict), or the sole servers under TP_MCP_STRICT. The SDK
  // namespaces these as mcp__<key>__<tool>; the PreToolUse gate auto-allows them.
  if (mcpServers && Object.keys(mcpServers).length) opts.mcpServers = { ...(opts.mcpServers || {}), ...mcpServers }
  if (cwd) opts.cwd = cwd
  if (model) opts.model = model
  opts.effort = effort
  // OS-enforced containment (Claude Code's own Seatbelt/bubblewrap sandbox) for lanes that
  // must not write outside their own worktree — the bridge passes this for review lanes.
  if (sandbox && typeof sandbox === 'object') opts.sandbox = sandbox
  // Fast mode is a session-scoped flag setting; live toggles go through applyFlagSettings.
  if (serviceTier === 'fast') opts.settings = { fastMode: true }
  // NB: resume is NOT baked into opts — runQuery sets it per-run from the live `sessionId`
  // (seeded from `resume`). That makes the resume target controllable: a re-create can point
  // it at persistedSessionId, and the "No conversation found" recovery can DROP it (clearing
  // sessionId) to re-run fresh. If it were in opts, the {...opts} spread would keep resuming
  // the dead id even after we cleared sessionId (Max 2026-07-02 recovery loop).
  // Force-enable Claude Code's predicted-next-prompt. `promptSuggestions: true`
  // alone defers to the server-side `tengu_prompt_suggestion` feature gate, which
  // Anthropic flips on/off during rollout — so the ghost-text chip silently died
  // mid-day with NO change on our side. CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION is the
  // documented override. opts.env REPLACES the child env, so spread the inherited one.
  opts.env = { ...(env || process.env), CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '1' }
  // Reasoning visible in the room when the model supports it (see wantsSummarizedThinking).
  // MUST run after opts.env: the custom-provider gate reads ANTHROPIC_BASE_URL from it.
  applyThinkingDisplay(opts, model)

  // Transcript healing lives at the TRUE resume point — see runQuery, right before
  // query() is (re)built. The old factory-time heal was gated on the closure constant
  // `resume`, so it ran only on the first open; a `/model` switch or a restart re-points
  // the live `sessionId` and re-enters runQuery, resuming a transcript that was never
  // re-healed (finding FBL-1). Healing inside runQuery covers EVERY resume path.

  // One-shot Haiku fallback suggestion. Runs on the SAME subscription auth as the room
  // (opts.env carries the OAuth — no API key needed), but as a BARE model call: no
  // settingSources, no MCP, no tools — so it's a fast cold call, not a full session boot.
  // Fed only `lastAssistantText` (trimmed). Never blocks a turn; any failure is silent.
  //
  // BUILT-IN ANTHROPIC PATH ONLY (`suggest`). On a lane running a registered custom
  // provider, opts.env carries that provider's ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN —
  // so this hardcoded `claude-haiku-4-5` call would spend the USER'S OWN BYOK credit on a
  // composer prefill they never asked for, at whatever (wrong, flagship) model the endpoint
  // maps the unknown id to. z.ai silently serves glm for any `claude-*` id, which is exactly
  // why this went unnoticed; a stricter provider 400s. This is an Anthropic-subscription
  // freebie — it does not get a per-provider small model, it gets switched off.
  const haikuSuggest = async () => {
    if (!suggest || lastTurnCause === 'worker_completion') return
    const seed = (lastAssistantText || '').trim().slice(-1500)
    if (!seed || closed) return
    try {
      let out = await claudeOneShot({
        prompt: `You are predicting the user's NEXT chat message, to prefill their composer. Given the assistant's latest reply below, output the single most likely next user message, short and natural. Infer the topic from the conversation itself (coding, personal, research, planning, anything) and predict a message about THAT topic; do not assume the person is talking about code. Often it is just "proceed", "go with option A", "yes do that", a brief follow-up, or an unrelated new question. One line, <=12 words, no preamble, no quotes, no markdown.\n\nAssistant's latest reply:\n"""\n${seed}\n"""\n\nNext user message:`,
        model: 'claude-haiku-4-5', cwd, env: opts.env, timeoutMs: 8000,
      })
      out = out.trim().split('\n')[0].replace(/^["'`]+|["'`]+$/g, '').trim().slice(0, 140)
      if (out && !sawSuggestion && !closed && !/^(sure|of course|certainly|let me know|i can help|happy to)\b/i.test(out)) {
        emit({ kind: 'suggestion', text: out, source: 'haiku' })
        process.stderr.write(`  ◆ [suggestion] haiku fallback: ${JSON.stringify(out)}\n`)
      }
    } catch { /* fallback failed (rate limit / abort / model error) — silent */ }
  }

  const admitColdStart = () => {
    const gate = typeof admitStart === 'function' ? admitStart() : { ok: true }
    if (gate?.ok !== false) return true
    emit({ kind: 'error', message: gate.reason || 'Host memory is critically low. This agent runtime was not started.', recoverable: true })
    return false
  }

  const runQuery = async ({ admitted = false } = {}) => {
    if (parking) return false
    if (!started && !admitted && !admitColdStart()) return false
    if (spawnT0 == null) spawnT0 = Date.now()
    started = true
    backgroundTaskCount = 0; backgroundSince = 0
    // Per-query AbortController (child of the session `ac`): lets a model switch kill
    // just this query. Resolve the previous qDone in case it's still pending.
    if (qDoneResolve) { try { qDoneResolve() } catch { /* noop */ } }
    let myDone = null
    qDone = new Promise((res) => { myDone = res })
    qDoneResolve = myDone
    let disposed = null
    const myAc = new AbortController()
    qAc = myAc
    const onParentAbort = () => { try { myAc.abort() } catch { /* noop */ } }
    ac.signal.addEventListener('abort', onParentAbort, { once: true })
    // Leave the lane idle and reopenable. Messages pushed before the next start would sit
    // in a stream nobody reads, so it gets a new one.
    const parkDead = () => {
      deaths.push(Date.now())
      finalizeOpenStreams(); toolStart.clear()
      disposal = new Promise((res) => { disposed = res })
      const oldInput = input
      input = makeInputStream()
      try { oldInput.end() } catch { /* noop */ }
      if (sessionId) sessionId = resumableSessionId()
      started = false
      emit({ kind: 'note', text: diedTooOften()
        ? 'The agent keeps stopping. Wait a minute, then send another message to start it again.'
        : 'The agent stopped. Send another message to start it again.' })
    }
    try {
      if (disposal) { const prior = disposal; disposal = null; await prior; if (closed || myAc.signal.aborted) return }
      // Heal the transcript we're about to REPLAY — at the true resume point, keyed on the
      // LIVE `sessionId` (not the factory-time `resume` constant). `sessionId` mutates:
      // recreateForSwitch re-points it to persistedSessionId and the restart / bad-resume
      // forks re-point it too, each re-entering runQuery. A `/model` switch (or restart) that
      // resumed a corrupted transcript — a dangling tool_use / tool_result-in-assistant left
      // by an aborted mid-tool turn — used to hit an Anthropic 400 (H42 class) and wedge the
      // lane on every send (finding FBL-1). sanitizeSession is idempotent + a no-op on clean
      // transcripts, so healing before EVERY resume is free. See transcript-sanitize.mjs.
      if (sessionId) {
        const healed = sanitizeSession(cwd || process.cwd(), sessionId)
        if (healed.blocks) process.stderr.write(`\n  ◆ healed ${healed.blocks} malformed tool block(s) in the transcript before resume.\n`)
      }
      // Learned skills resolve HERE, at the real query start, not at lane open: a
      // restored or lazy lane may boot long after the bridge did, and must load the
      // library as it is now. A function is materialized fresh per query start.
      let learnedPlugins = learnedSkillPlugins
      if (typeof learnedSkillPlugins === 'function') {
        try { learnedPlugins = learnedSkillPlugins() } catch (e) { learnedPlugins = null; console.error('[claude-session] learned skills unavailable:', e?.message || e) }
      }
      const pluginOpts = Array.isArray(learnedPlugins) && learnedPlugins.length ? { plugins: learnedPlugins } : {}
      const baseOpts = { ...opts, ...pluginOpts }
      // A personal lane drops the coding persona, host settings, plugins, and host
      // MCP servers, keeping only the account login and the thinkpool tools.
      const lanePersonality = personalityNow()
      bootedPersonality = personalityText(lanePersonality)
      const queryOpts = personalNow() ? personalQueryOptions(baseOpts, { withLogin: withUserClaudeLogin, personality: lanePersonality }) : baseOpts
      q = query({ prompt: input.stream, options: { ...queryOpts, abortController: myAc, ...(sessionId ? { resume: sessionId } : {}) } })
      for await (const m of q) {
        if (closed) break
        let steerCarriesOver = false
        let commandCids = []
        // SDK-initiated continuation (2026-12-18): the SDK runs model work that no
        // sendTurn started. A queued background-task notice settles as its own empty
        // result (num_turns 0) before the person's message runs, and a finished
        // background task wakes the agent after its turn's result. Without this the
        // lane stayed idle through that work: no spinner, Stop, or stall watchdog in
        // the room, and its events reused the settled turn's revision. Model activity
        // re-opens the turn BEFORE it is emitted, so the bridge's per-event busy sync
        // opens a fresh revision. Stop's swallow window and an in-flight abort keep a
        // stopped turn stopped.
        if (!turnActive && !interrupting && !abortPending && startsSdkModelActivity(m)) {
          turnActive = true; turnHadOutput = false; lastEvtTs = Date.now(); stalledSent = false; stallRetried = false
        }
        switch (m.type) {
          case 'system':
            if (m.subtype === 'background_tasks_changed') {
              const live = backgroundWorkCount(m.tasks)
              if (live > 0 && backgroundTaskCount === 0) backgroundSince = Date.now()
              if (live === 0) backgroundSince = 0
              backgroundTaskCount = live
              break
            }
            // Live thinking-token progress — the running estimate while the
            // model reasons, surfaced as the indicator's ↓ N tokens. Coarse,
            // emitted during extended thinking; not a per-token stream.
            if (m.subtype === 'thinking_tokens') {
              // The reasoning-phase estimate (smooth, but approximate). Only
              // surface it BEFORE real output streams — once message_delta gives
              // us authoritative output_tokens (which already include thinking),
              // that supersedes the estimate so the count never jumps backwards.
              if (turnBaseOut + curMsgOut === 0) emit({ kind: 'thinking_tokens', tokens: m.estimated_tokens, delta: m.estimated_tokens_delta })
              break
            }
            // compact_boundary — the authoritative compaction event (replaces the
            // old heuristic): trigger ('manual' for /compact vs 'auto') + the token
            // count before compaction. Emit a real recap card the room can pin.
            if (m.subtype === 'compact_boundary') {
              forceFullReminder = true
              emit({ kind: 'compaction', trigger: m.compact_metadata?.trigger || 'auto', preTokens: m.compact_metadata?.pre_tokens ?? null, postTokens: m.compact_metadata?.post_tokens ?? null })
              // Refresh the ctx% meter RIGHT AFTER compaction — it otherwise only updates at
              // turn-end, so the mode row kept showing the stale PRE-compaction window
              // ("ctx 90% even though we just compacted", Max 2026-07-02). Re-query the live
              // context usage so the meter drops to the compacted size immediately.
              ;(async () => {
                try {
                  const c = await q?.getContextUsage?.()
                  if (c) { emit({ kind: 'usage', ctx: contextUsageFromSdk(c) }); if (c.model) curModel = c.model }
                } catch { /* control req may be unavailable */ }
              })()
              break
            }
            // An API retry (429/529/overload/first-byte timeout) used to leave the room
            // silent until the 90s watchdog note. Surface it as transient active-status
            // chrome (never a transcript row) and count it as liveness.
            if (m.subtype === 'api_retry') {
              lastEvtTs = Date.now()
              emitRaw({ kind: 'active-status', message: claudeApiRetryStatus(m) })
              break
            }
            // Every other non-init system message (task_started / task_notification /
            // task_progress, hook progress, status, ...) is liveness only. It must NOT fall
            // through to the init branch below: that re-emitted a `system` event whose
            // catalog carried only the four bridge controls, so installed skills vanished
            // from the command picker mid-turn (and background Bash tasks, which report via
            // task_* rather than tool output, never counted as activity for the watchdog).
            if (m.subtype && m.subtype !== 'init') {
              lastEvtTs = Date.now()
              break
            }
            if (m.session_id) sessionId = m.session_id
            // Cold-start timing — the init system message is when the terminal is
            // usable, so spawn→here IS the latency the user waits on. One line per
            // open. Compare a normal open vs one with TP_MCP_STRICT=1 to read off how
            // many ms the host MCP servers cost. (each resume also pays a sanitizeSession heal — see runQuery.)
            if (!readyLogged) {
              readyLogged = true
              process.stderr.write(`\n  ◆ session ready in ${Date.now() - spawnT0}ms — MCP ${process.env.TP_MCP_STRICT === '1' ? 'OFF' : 'on'}${resume ? ', resume' : ', fresh'}.\n`)
            }
            // The init advertises both real Skills and Claude Code's TUI/profile
            // palette.  Normalise it to the structured room contract: supported
            // bridge controls plus installed Skills, never unsafe interactive or
            // profile-global commands (see claude-command-catalog.mjs).
            // Prefer the INTENDED model (opts.model — set at open and on every /model switch)
            // over the message's own `m.model`. A RESUMED session REPLAYS the transcript's old
            // init messages, all carrying the PRE-switch model, and each one used to reset the
            // displayed model back (Max 2026-07-02: switch to Fable, then 24 replayed
            // "init model=claude-opus-4-8" dragged the chip back to Opus with no result yet to
            // correct it). opts.model reflects what the session will actually run, so trust it.
            curModel = opts.model || m.model || model || curModel
            if (Array.isArray(m.slash_commands)) nativeSlashCommands = new Set(m.slash_commands.map((c) => String(typeof c === 'string' ? c : c?.name || '').replace(/^\/+/, '')).filter(Boolean))
            emit({ kind: 'system', sessionId, model: opts.model || m.model || model || null, commands: normalizeClaudeCommandCatalog({ slashCommands: m.slash_commands, skills: m.skills }) })
            // AskUserQuestion regression guard — the init message carries the session's
            // real tool list. If a caret SDK bump silently dropped AskUserQuestion from
            // it (the 2026-07-08 outage), surface it loudly instead of a dead card. One-
            // shot per session (resumed sessions replay init messages). Fails open when
            // the message shape carries no tools[].
            if (!sdkToolsChecked && Array.isArray(m.tools)) {
              sdkToolsChecked = true
              const regression = askUserQuestionRegression(m.tools, SDK_VERSION)
              if (regression) {
                process.stderr.write(`\n  ⚠⚠ ${regression}\n`)
                emit({ kind: 'error', message: regression })
              }
            }
            // Dynamic model list — ask the SDK for its OWN supported models and surface
            // them to the room so the /model picker renders live options (incl. new
            // models like Fable) instead of a hardcoded three-item list. Fire-and-forget:
            // older rooms just never receive it and keep their static fallback; a query
            // that lacks supportedModels() (old SDK) silently no-ops. One-shot per session.
            if (!modelsSent) {
              modelsSent = true
              Promise.resolve(q?.supportedModels?.()).then((ms) => {
                const models = projectClaudeModels(ms)
                if (models.length) { modelCatalog = models; emit({ kind: 'models', models }) }
              }).catch(() => { /* no list available — room keeps its fallback */ })
            }
            break
          case 'assistant':
            clearResilienceDeadline()
            // Any assistant block (including a tool_use) has crossed the replay
            // boundary. A same-target retry is only safe before visible output.
            turnResilience?.visibleOutput()
            // Stamp tool-call start times so tool_result can report a duration.
            for (const b of (m.message?.content || [])) {
              if (b?.type === 'tool_use' && b.id) toolStart.set(b.id, { at: Date.now(), name: b.name, input: b.input })
            }
            // parentToolUseId: non-null when this assistant message comes from a
            // sub-agent (Task tool) — the universal nesting spine. Thread it so the
            // room can group sub-agent activity under its parent Task card.
            // Capture the latest assistant prose — the only context the Haiku fallback needs.
            { const txt = (m.message?.content || []).filter((b) => b?.type === 'text').map((b) => b.text).join('\n').trim(); if (txt) lastAssistantText = txt }
            if (turnActive) { turnHadOutput = true; lastOutputAt = Date.now() }
            {
              const blocks = simplifyBlocks(m.message?.content)
              const parentToolUseId = m.parent_tool_use_id || null
              // Completed text blocks replace their live stream shells in place (same
              // replacesCid contract as Codex item/completed). Claude Code emits one
              // assistant message per completed block, so shells resolve in block order.
              const open = parentToolUseId ? [] : [...textStreams.entries()].filter(([, s]) => s.messageId === m.message?.id)
              if (!open.length) {
                emit({ kind: 'assistant', blocks, parentToolUseId })
              } else {
                for (const block of blocks) {
                  if (block.type === 'text' && open.length) {
                    const [key, state] = open.shift()
                    textStreams.delete(key)
                    emit({ kind: 'assistant', blocks: [block], parentToolUseId, replacesCid: state.cid })
                  } else {
                    emit({ kind: 'assistant', blocks: [block], parentToolUseId })
                  }
                }
              }
            }
            break
          case 'user':
            // tool_result blocks arrive on the user-role echo
            for (const b of (m.message?.content || [])) {
              if (b?.type === 'tool_result') {
                if (turnActive) { turnHadOutput = true; lastOutputAt = Date.now() }
                clearResilienceDeadline()
                turnResilience?.visibleOutput({ tool: true })
                const start = toolStart.get(b.tool_use_id)
                if (start != null) toolStart.delete(b.tool_use_id)
                const evidence = evidenceForToolResult(start?.name, b.content)
                emit({ kind: 'tool_result', toolUseId: b.tool_use_id, content: b.content, ...(evidence ? { evidence } : {}), isError: !!b.is_error, durationMs: start?.at != null ? Date.now() - start.at : undefined, parentToolUseId: m.parent_tool_use_id || null })
              }
            }
            break
          case 'stream_event': {
            // Live output-token progress for the thinking indicator. message_delta
            // carries the running output_tokens for the current assistant message;
            // message_start opens a new one (fold the finished message into the
            // turn base first). Authoritative + monotonic within a turn.
            const ev = m.event
            // Live reply text (Codex parity): accumulate text_delta per content block and
            // emit a cumulative assistant_stream snapshot under a stable cid. Top-level only;
            // sub-agent prose stays nested under its Task card via the completed message.
            if (!m.parent_tool_use_id) {
              if (ev?.type === 'message_start') streamMsgId = ev.message?.id || null
              else if (ev?.type === 'content_block_start' && ev.content_block?.type === 'text' && streamMsgId) {
                const key = `${streamMsgId}:${ev.index}`
                textStreams.set(key, { cid: streamCid(key), text: ev.content_block.text || '', messageId: streamMsgId })
              } else if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && streamMsgId) {
                const state = textStreams.get(`${streamMsgId}:${ev.index}`)
                if (state && ev.delta.text) {
                  state.text += ev.delta.text
                  if (turnActive) { turnHadOutput = true; lastOutputAt = Date.now() }
                  emit({ kind: 'assistant_stream', cid: state.cid, text: state.text, streaming: true })
                }
              }
            }
            if (ev?.type === 'message_start') {
              turnBaseOut += curMsgOut
              curMsgOut = ev.message?.usage?.output_tokens || 0
              emit({ kind: 'thinking_tokens', tokens: turnBaseOut + curMsgOut })
            } else if (ev?.type === 'message_delta' && ev.usage) {
              curMsgOut = ev.usage.output_tokens ?? curMsgOut
              emit({ kind: 'thinking_tokens', tokens: turnBaseOut + curMsgOut })
            }
            break
          }
          case 'result':
            clearResilienceDeadline()
            if (m.session_id) sessionId = m.session_id
            // Bad resume target: the CLI can't find the session we tried to resume — a forked
            // id that was never persisted, or a pruned transcript. It surfaces as an is_error
            // RESULT (subtype error_during_execution), NOT a thrown error, so it bypasses the
            // catch below and used to loop forever on the dead id (Max 2026-07-02, sid 6db6c1e3
            // stuck across restarts + model switches). Drop the resume for good, re-run FRESH
            // on the current model, and re-deliver the in-flight turn so nothing is lost.
            if (m.is_error && Array.isArray(m.errors) && m.errors.some((x) => /no conversation found/i.test(String(x))) && (sessionId || persistedSessionId) && restartCount < RESTART_MAX) {
              restartCount++
              const wasActive = turnActive
              turnActive = false
              sessionId = null; persistedSessionId = null   // never resume the dead id again
              emit({ kind: 'note', text: 'The previous session wasn’t found. Continuing in a new one.' })
              const oldInput = input
              input = makeInputStream()
              try { oldInput.end() } catch { /* noop */ }
              const replay = wasActive ? lastTurnText : null
              restartTimer = setTimeout(() => {
                restartTimer = null
                if (closed) return
                runQuery()
                if (replay != null) { turnActive = true; lastEvtTs = Date.now(); stalledSent = false; input.push([{ type: 'text', text: replay }, { type: 'text', text: lastTurnReminder || roomReminder(replay, { forceFull: true }) }]) }
              }, 300)
              break
            }
            // Swallow the interrupt's redundant teardown results (see `interrupting` above):
            // abort() already emitted the one canonical aborted boundary. `success` (and any
            // non-teardown subtype) always emits; only the aborted/error_during_execution pair
            // the interrupt churns out is dropped, and only inside the timer-bounded window.
            // This guard MUST precede resilient `is_error` handling: the second teardown echo
            // is itself an is_error result and may arrive after the next turn has installed a
            // new controller. Letting it reach that controller would retry the wrong prompt.
            if (interrupting && (m.subtype === 'aborted' || m.subtype === 'error_during_execution')) {
              // A late teardown echo from the stopped turn may arrive after the
              // next turn is accepted. Swallow the echo, but only mutate liveness
              // while the stopped revision still owns the lane.
              if (resilienceTurnRevision === interruptingRevision) turnActive = false
              break
            }
            // Some SDK transport failures arrive as an error result instead of a
            // thrown iterator error. Treat them identically, without serializing
            // `m.errors` or `m.result` into the room event stream.
            if (m.is_error && turnResilience) {
              if (resilienceRetryPending) break
              turnResilience.failure({ message: Array.isArray(m.errors) ? m.errors.join(' ') : m.result, status: m.status ?? m.statusCode, code: m.code })
              turnActive = false
              retryResilientTurn()
              break
            }
            finalizeOpenStreams()            // an interrupted block keeps its partial text, no orphan shell
            turnBaseOut = 0; curMsgOut = 0   // reset the live token count for the next turn
            turnActive = false               // turn settled → stall watchdog stands down
            toolStart.clear()
            // A steer pushed after this turn's last output was not folded into it: the SDK
            // starts a new turn from it right after this result. Keep the lane busy so the
            // roster, Stop, and the stall watchdog cover that continuation.
            steerCarriesOver = m.subtype === 'success' && lastSteerAt > lastOutputAt
            commandCids = settleCommands(steerCarriesOver ? Math.max(lastOutputAt, turnPromptAt) : Infinity)
            lastSteerAt = 0; lastSteerPushAt = 0
            // A model switch requested mid-turn was deferred — apply it now the turn is done.
            // Defer to the next tick so recreateForSwitch (which awaits THIS loop's qDone)
            // doesn't await itself; the setTimeout runs after this iterator yields.
            if (pendingSwitch) { pendingSwitch = false; setTimeout(() => { if (!closed) recreateForSwitch() }, 0) }
            if (m.subtype === 'success') { restartCount = 0; deaths = []; if (sessionId) persistedSessionId = sessionId }   // ONLY a real success refills the
            if (m.subtype === 'success') { turnResilience?.success(); turnResilience = null }
            // auto-restart budget (else a flapping connection that lands one aborted turn between
            // drops refills every cycle past RESTART_MAX) — and marks this session id durably
            // persisted so a later model-switch re-create can safely resume it.
            forceStopped = false
            stallRetried = false   // a turn settled → the next turn gets a fresh auto-retry budget
            // Ground-truth the model from THIS turn's modelUsage (the models actually billed
            // this turn), not the init/system messages — a RESUMED session REPLAYS the prior
            // transcript's init messages, so curModel got polluted back to the pre-switch model
            // even though the turn really ran on the switched one (Max 2026-07-02: chip showed
            // Opus while inference was Fable). Pick the model that did the most generating.
            if (m.modelUsage && typeof m.modelUsage === 'object') {
              let best = null, bestOut = -1
              for (const [mid, u] of Object.entries(m.modelUsage)) {
                const out = (u?.outputTokens ?? 0)
                if (out > bestOut) { bestOut = out; best = mid }
              }
              if (best) curModel = best
            }
            // resultText: the SDK's final assistant text, clipped. The bridge folds it
            // into the `turn-done` push body ("<lane> — done: <summary>") so a banner
            // says what happened, not just that something did. Clipped + whitespace-
            // collapsed here so neither the broadcast frame nor the persisted log grows
            // by a full turn's prose. Absent on aborted/error results — nothing to say.
            { const rt = typeof m.result === 'string' ? m.result.replace(/\s+/g, ' ').trim().slice(0, 200) : ''
              emit({ kind: 'result', subtype: m.subtype, sessionId, model: curModel, costUsd: m.total_cost_usd, usage: m.usage, numTurns: m.num_turns, durationMs: m.duration_ms ?? null, denials: Array.isArray(m.permission_denials) ? m.permission_denials.length : 0, resultText: rt || null, commandCids }) }
            if (steerCarriesOver) { turnActive = true; turnHadOutput = false; lastEvtTs = Date.now(); stalledSent = false; stallRetried = false }
            // Arm the Haiku fallback: if Claude's own prompt_suggestion doesn't arrive within
            // the window, generate one from the last assistant reply. (Skip aborted turns.)
            if (sugTimer) clearTimeout(sugTimer)
            if (m.subtype !== 'aborted' && lastTurnCause !== 'worker_completion') sugTimer = setTimeout(() => { sugTimer = null; if (!sawSuggestion && !closed) haikuSuggest() }, SUGGEST_FALLBACK_MS)
            // Surface a usage/context meter (chrome, not a transcript line). The
            // context window % comes from the control request; cost is cumulative.
            ;(async () => {
              let ctx = null
              try {
                const c = await q?.getContextUsage?.()
                if (c) { ctx = contextUsageFromSdk(c); if (c.model) curModel = c.model }
              } catch { /* control req may be unavailable */ }
              const u = m.usage || {}
              emit({ kind: 'usage', costUsd: m.total_cost_usd ?? null, tokens: (u.input_tokens || 0) + (u.output_tokens || 0), ctx })
            })()
            break
          case 'prompt_suggestion':
            // Claude Code's own predicted next prompt (promptSuggestions opt-in).
            // Arrives once per turn AFTER `result`; surfaced verbatim as ephemeral
            // chrome (a ghost-text chip in the room composer), never persisted.
            if (sugTimer) { clearTimeout(sugTimer); sugTimer = null }   // built-in won — cancel the Haiku fallback
            if (m.suggestion) { sawSuggestion = true; emit({ kind: 'suggestion', text: m.suggestion }) }
            break
          case 'tool_progress':
            // A long-running tool is still alive (the SDK heartbeats it). Liveness only:
            // without this a quiet 5-minute Bash tripped the watchdog mid-command.
            lastEvtTs = Date.now()
            break
          case 'rate_limit_event': {
            // Subscription limit state changed. Keep the latest snapshot for /usage and
            // /credits; say something in the room only when it matters (warning/rejected).
            const info = m.rate_limit_info || null
            const prev = rateLimit?.status
            rateLimit = info ? { ...info, at: Date.now() } : rateLimit
            if (info) { try { onRateLimitSnapshot?.({ ...rateLimit }) } catch { /* observer never breaks the loop */ } }
            if (info && info.status !== 'allowed' && info.status !== prev) {
              const line = claudeRateLimitLine(info)
              if (line) emit({ kind: 'note', text: line })
            }
            break
          }
          default:
            break
        }
      }
      // The SDK stream ended with no error although nobody ended it: the process is gone.
      // A resilient custom-provider turn is left to its own deadline and retry budget.
      if (!closed && !parking && !turnResilience && !myAc.signal.aborted) {
        clearResilienceDeadline()
        if (turnActive) { turnActive = false; emit({ kind: 'error', message: 'The agent process ended before finishing this turn.' }) }
        parkDead()
      }
    } catch (e) {
      clearResilienceDeadline()
      if (closed) return
      // This query was intentionally aborted (a model switch superseded it, or the
      // session is ending) — not a real error. Stay silent; the re-create owns what's next.
      if (myAc.signal.aborted) return
      const msg = e?.message || String(e)
      // Enabled custom-provider turns have a strict, per-turn controller. It
      // classifies the raw transport error locally, then either admits one exact
      // replay before any output or terminates without putting provider details in
      // the room. The legacy path below is intentionally untouched when disabled.
      if (turnResilience && turnActive) {
        turnResilience.failure({ message: msg, status: e?.status ?? e?.statusCode, code: e?.code })
        turnActive = false
        retryResilientTurn()
        return
      }
      // onEvent is also the bridge's synchronous busy-edge sampling point. The
      // query has already ended here, so publish the failure only after clearing
      // the turn. Otherwise a non-recoverable SDK error leaves the roster on its
      // last `busy: true` announce until a tab refocus asks for fresh state.
      turnActive = false
      emit({ kind: 'error', message: msg })
      // Auto-restart a transient upstream stream drop: re-run query() with
      // resume so the conversation continues. Bounded by RESTART_MAX (reset on
      // each successful result) so a persistent outage can't loop forever; a
      // fresh input stream is needed because the throw killed the old iterator.
      if (RECOVERABLE.test(msg) && restartCount < RESTART_MAX) {
        restartCount++
        observeRecovery('stream_reconnect', { failureClass: 'network' })
        emit({ kind: 'note', text: `Connection dropped. Reconnecting (${restartCount} of ${RESTART_MAX}).` })
        // End the OLD input stream before swapping — else its generator leaks
        // (suspended forever) and a turn pushed into it after the throw is silently
        // lost (push returns false on an ended stream, so sendTurn can surface it).
        const oldInput = input
        input = makeInputStream()
        try { oldInput.end() } catch { /* noop */ }
        // Track the timer so end() can cancel it, and re-check `closed` at fire time
        // so a session torn down during the backoff doesn't spawn a zombie SDK child.
        restartTimer = setTimeout(() => { restartTimer = null; if (!closed) runQuery() }, Math.min(1000 * restartCount, 4000))   // 1s, 2s, 4s backoff
        return
      }
      // Resume target vanished (a forked session id that was never persisted, or a pruned
      // transcript): drop the resume and re-run FRESH so the turn/switch still lands instead
      // of hard-failing. Bounded by RESTART_MAX. Loses only the resumed history, not the turn.
      if (/no conversation found/i.test(msg) && sessionId && restartCount < RESTART_MAX) {
        restartCount++
        sessionId = null; persistedSessionId = null
        const oldInput = input
        input = makeInputStream()
        try { oldInput.end() } catch { /* noop */ }
        restartTimer = setTimeout(() => { restartTimer = null; if (!closed) runQuery() }, 300)
        return
      }
      // The bridge's onEvent self-heal replaces this session for "No conversation found",
      // so this one stays closed. Any other death leaves the lane reopenable.
      if (/no conversation found/i.test(msg)) closed = true
      else if (!closed) parkDead()
    } finally {
      ac.signal.removeEventListener('abort', onParentAbort)
      if (qAc === myAc) qAc = null
      // Await the SDK query's disposal so the underlying CLI PROCESS is actually dead
      // before qDone resolves — otherwise a model-switch re-create races the dying process
      // on the session file lock and the resumed query keeps the OLD model (proven 2026-07-02;
      // q.return() waits on the transport exit, bounded internally to ~2s).
      try { await q?.return?.() } catch { /* already disposed */ }
      myDone()
      if (qDoneResolve === myDone) qDoneResolve = null
      disposed?.()
    }
  }
  // Re-create the query resuming the SAME session on the switched model (opts.model).
  // Used when a live setModel isn't possible (resumed session). Tears the current query
  // fully down and AWAITS its exit before re-running, so the two processes never race on
  // the session file lock (a concurrent re-create keeps the OLD model — proven 2026-07-02).
  const recreateForSwitch = async () => {
    if (closed || parking || !started) return
    const dying = qDone
    const oldInput = input
    input = makeInputStream()          // fresh stream for the re-created query
    if (qAc) { try { qAc.abort() } catch { /* noop */ } }   // kill the current query's process
    try { oldInput.end() } catch { /* noop */ }
    try { await dying } catch { /* noop */ }               // wait until it's actually dead
    await sleep(300)                                        // brief lock-release margin
    // Resume the last DURABLY-PERSISTED session first: the aborted query may have forked
    // to a session id that was never written to disk, and resuming that fails with "No
    // conversation found" (Max 2026-07-02, sid 6db6c1e3). When no turn has completed yet
    // (first turn aborted, then /model) there is no persisted id — resume the live id if
    // its transcript exists, instead of launching with no resume at all (2026-09-30).
    sessionId = resumableSessionId()
    if (!closed && !parking) runQuery()                     // relaunch on opts.model + resume
  }
  // Abort a wedged turn (no event, no throw — the SDK's `for await` blocked inside an
  // internal retry, e.g. an Anthropic 529-overload window) and re-run it ONCE, preserving
  // the prompt. Mirrors recreateForSwitch's teardown-then-relaunch (abort qAc → swap the
  // input stream → await the dying query's disposal so the two processes never race on the
  // session file lock → resume the durable id) and then RE-PUSHES lastTurnText so the turn
  // continues instead of being lost. The stall error was already surfaced by the watchdog
  // (emitRaw of stallEvent('retry', …)); this adds a 'note' once the fresh turn is armed.
  // Bounded to one call per turn by stallRetried (set in the interval before we're called).
  const retryStalledTurn = async (quietMs, { continueTurn = true } = {}) => {
    if (closed) return
    stallRetried = true
    const wasActive = turnActive
    // NEVER replay a `/compact`. The abort below is what cancels an in-flight compaction, and
    // re-pushing the command just feeds the next abort. stallDecision already stands down while
    // `compacting` is armed, so this is the belt for the window where the flag was cleared by a
    // mid-compaction error but lastTurnText is still the command.
    // Replay the exact prompt ONLY when the turn produced no output yet (the hung call was
    // the first one, so nothing ran). Once any assistant/tool output exists, commands may
    // already have executed: send a continuation that inspects state instead (Codex parity,
    // 298170af). The 2026-09-26 room log showed the verbatim replay firing after Bash had run.
    const resumeLive = wasActive && turnHadOutput
    const replay = !continueTurn || !wasActive || isCompactTurn(lastTurnText)
      ? null
      : resumeLive ? CLAUDE_STALL_CONTINUATION_PROMPT : lastTurnText
    finalizeOpenStreams()
    toolStart.clear()
    turnActive = false                                     // unblock between-turns updates while we tear down
    const dying = qDone
    const oldInput = input
    input = makeInputStream()                              // fresh stream for the relaunched query
    if (qAc) { try { qAc.abort() } catch { /* noop */ } }  // unblock the wedged for-await → its catch disposes the process
    try { oldInput.end() } catch { /* noop */ }
    try { await dying } catch { /* noop */ }               // wait until the old query is actually dead (avoids the lock race)
    await sleep(300)                                       // brief lock-release margin
    // A pre-output replay resumes the durably-persisted id (recreateForSwitch invariant). A
    // continuation must resume the LIVE id: that transcript holds this turn's prompt and the
    // tool calls that already ran, which is exactly the context the continuation inspects.
    // If the live id turns out to be unresumable, the "No conversation found" recovery replays
    // lastTurnText, so point it at the continuation (never the original prompt).
    if (!resumeLive) sessionId = resumableSessionId()
    if (replay === CLAUDE_STALL_CONTINUATION_PROMPT) lastTurnText = replay
    if (closed) return
    runQuery()
    if (replay != null) {
      turnActive = true; turnHadOutput = false; lastEvtTs = Date.now(); stalledSent = false   // re-arm liveness for the retried turn
      // Match sendTurn's block shape: a slash command goes clean; a normal turn keeps the reminder.
      input.push(/^\s*\//.test(replay) ? [{ type: 'text', text: replay }] : [{ type: 'text', text: replay }, { type: 'text', text: lastTurnReminder || roomReminder(replay, { forceFull: true }) }])
      emitRaw({ kind: 'note', text: replay === CLAUDE_STALL_CONTINUATION_PROMPT
        ? 'The turn stalled. Continuing on a new connection, without repeating your message.'
        : 'The turn stalled. Trying again on a new connection.' })
    } else if (wasActive) {
      // No continuation: close the turn with the canonical aborted boundary so the room
      // leaves "working" and the transcript does not auto-continue on the next resume.
      emit({ kind: 'result', subtype: 'aborted', sessionId, commandCids: settleCommands() })
    }
  }
  // A resilience retry has to wait for the failed Query's disposal: otherwise the
  // replay races its session-file lock. Admission is deliberately before runQuery(),
  // so a refused cap/circuit sends no second provider submission.
  const retryResilientTurn = () => {
    if (closed || abortPending || resilienceRetryPending) return
    const retryingTurn = turnResilience
    const retryingRevision = resilienceTurnRevision
    const retryingBlocks = lastTurnBlocks
    resilienceRetryPending = true
    const dying = qDone
    const oldInput = input
    input = makeInputStream()
    try { oldInput.end() } catch { /* noop */ }
    restartTimer = setTimeout(async () => {
      restartTimer = null
      try { await dying } catch { /* disposal failure still fails closed below */ }
      if (closed || !resilienceRetryPending || turnResilience !== retryingTurn || resilienceTurnRevision !== retryingRevision) return
      if (!(await admitResilientSubmission())) {
        resilienceRetryPending = false
        finishResilientFailure()
        return
      }
      if (closed || !resilienceRetryPending || turnResilience !== retryingTurn || resilienceTurnRevision !== retryingRevision) return
      resilienceRetryPending = false
      turnActive = true
      lastEvtTs = Date.now()
      stalledSent = false
      runQuery()
      // This is the exact previously accepted prompt block array, not a rebuilt
      // string/reminder. It is only reached before assistant or tool output.
      if (retryingBlocks) input.push(retryingBlocks)
      armResilienceDeadline()
    }, 0)
  }
  const finishResilientFailure = () => {
    clearResilienceDeadline()
    turnActive = false
    turnResilience = null
    // The failed Query is gone, but the lane remains recoverable for a later
    // human turn. `started=false` ensures that turn creates a fresh Query rather
    // than pushing into the ended stream.
    started = false
    emit({
      kind: 'error',
      message: 'The configured provider could not complete this turn. Nothing else was sent.',
      recoverable: true,
    })
  }
  // A custom resilient session defers its otherwise-eager query creation until a
  // turn clears the injected admission gate. Disabled and built-in sessions retain
  // their existing eager start and RESTART_MAX behavior.
  if (!lazy && !resilienceEnabled) runQuery()

  // Steering needs a live query and an ordinary turn: a /compact must stay a single-block
  // command, a resilient custom-provider turn must replay byte-for-byte, and a Stop/retry
  // in flight owns the input stream.
  const canSteerNow = () => started && !closed && !parking && !compacting && !resilienceEnabled && !abortPending && !resilienceRetryPending && !interrupting
  // Fast mode per the SDK's own model catalog; unknown models (catalog not loaded yet or a
  // custom provider) are treated as unsupported rather than guessed.
  // The catalog is keyed by the picker's values (aliases like `opus`, or full ids for older
  // models), which is exactly what opts.model carries; the host default is `default`.
  const catalogEntry = (id) => {
    const key = String(id || 'default').replace(/\[1m\]$/i, '')
    return modelCatalog.find((x) => String(x.value).replace(/\[1m\]$/i, '') === key) || null
  }
  const modelSupportsFast = (id) => {
    if (resilience?.providerId) return false
    const hit = catalogEntry(id)
    return Array.isArray(hit?.serviceTiers) && hit.serviceTiers.includes('fast')
  }

  return {
    // A lazy (restored-idle) session cold-boots the query on its first turn. input.push
    // is queue-backed, so the pushed turn buffers and runs once the query is ready.
    // Live mid-turn steering is available once the query is running and the active turn is
    // an ordinary one (not a /compact, not a custom-provider resilient turn whose exact
    // prompt blocks must stay replayable). The bridge announces this to the room.
    get canSteer() { return canSteerNow() },
    // P0 steer latency: bridge-local instant of the most recent steer push (0 if
    // none this session). Read-only; observation only.
    get lastSteerPushAt() { return lastSteerPushAt },
    get supportsFastMode() { return modelSupportsFast(opts.model) },
    // Effort levels the CURRENT model accepts, from the SDK catalog; null when unknown.
    get effortLevels() { const hit = catalogEntry(opts.model); return Array.isArray(hit?.efforts) ? hit.efforts : null },
    get serviceTier() { return serviceTier },
    get rateLimit() { return rateLimit },
    get models() { return modelCatalog },
    setServiceTier(tier) {
      const next = tier === 'fast' ? 'fast' : 'default'
      if (closed || turnActive) return false
      if (next === 'fast' && !modelSupportsFast(opts.model)) return false
      serviceTier = next
      if (next === 'fast') opts.settings = { ...(typeof opts.settings === 'object' && opts.settings ? opts.settings : {}), fastMode: true }
      else if (opts.settings && typeof opts.settings === 'object') { const { fastMode: _drop, ...rest } = opts.settings; opts.settings = Object.keys(rest).length ? rest : undefined }
      if (started && q?.applyFlagSettings) Promise.resolve(q.applyFlagSettings({ fastMode: next === 'fast' ? true : null })).catch((e) => console.error('[claude-session] applyFlagSettings(fastMode) failed:', e?.message || e))
      return true
    },
    sendTurn(text, options = {}) { if (closed || parking || abortPending || resilienceRetryPending) return false
      // Steer: fold this message into the ACTIVE turn instead of queueing a new one. The SDK
      // consumes a user message pushed mid-turn at its next model call (verified against
      // 0.3.283: one result, the steer honoured). Per-turn state (lastTurnText, retry
      // budget, reminder) stays with the original prompt so stall recovery still targets it.
      if (turnActive && canSteerNow() && !/^\s*\//.test(String(text))) {
        const steerBlocks = [{ type: 'text', text: String(text) }, ...claudeImageBlocks(options?.images)]
        if (!input.push(steerBlocks)) return false
        trackCommand(options)
        lastSteerAt = Date.now(); lastSteerPushAt = lastSteerAt; lastEvtTs = lastSteerAt; stalledSent = false
        return true
      }
      if (!started && diedTooOften()) return false
      if (!started && !admitColdStart()) return false; if (!started && prepareCwd) { try { const next = prepareCwd(); if (next) { cwd = next; opts.cwd = next } } catch { /* keep original cwd */ } } turnActive = true; sawSuggestion = false; lastTurnText = String(text); lastTurnCause = normalizeThinkPoolTurnCause(options?.turnCause); if (sugTimer) { clearTimeout(sugTimer); sugTimer = null } lastEvtTs = Date.now(); stalledSent = false; stallRetried = false; forceStopped = false; turnHadOutput = false; lastOutputAt = 0; lastSteerAt = 0; lastSteerPushAt = 0; toolStart.clear(); textStreams.clear()
      trackCommand(options); turnPromptAt = Date.now()
      const t = String(text)
      const images = /^\s*\//.test(t) ? [] : claudeImageBlocks(options?.images)
      const promptIndex = userPromptNo++
      const thisTurnForceFull = forceFullReminder
      forceFullReminder = /^\s*\/(?:compact|clear|reset)\b/i.test(t)
      lastTurnReminder = /^\s*\//.test(t) ? null : roomReminder(t, { promptIndex, forceFull: thisTurnForceFull, turnCause: lastTurnCause })
      // Arm the compaction window BEFORE the push: from here until the `compaction` milestone
      // (or the turn's result) the SDK is allowed to be silent for minutes without the stall
      // watchdog aborting it. See turn-stall.mjs — aborting a compaction is what produced
      // `AbortError: Compaction canceled.` in the room.
      compacting = isCompactTurn(t)
      // SDK 0.3.198 only recognizes a slash command (/compact, /clear, custom /cmds) when the
      // user message is a SINGLE text block. Appending the per-turn ROOM NOW <system-reminder>
      // as a 2nd block made 0.3.198 treat /compact as a plain turn → compaction silently
      // no-op'd (Max, 2026-07-02; 0.3.185 tolerated the extra block, 0.3.198 tightened it —
      // verified against the SDK: single-block → the compact command RUNS, two-block → not
      // recognized). So a slash command goes CLEAN; conversational turns keep the reminder.
      // Normal turns never start with "/" (composeAgentStdin prepends the preamble), and the
      // web already routes "/"-prefixed input as a command (pane.jsx), so this matches intent.
      // Attached room images ride as native image blocks (Codex/Hermes parity) instead of a
      // path the model must spend a Read call on. The quoted path stays in the text as the
      // fallback for any image the encoder skipped (unsupported type or over the size cap).
      lastTurnBlocks = /^\s*\//.test(t) ? [{ type: 'text', text: t }] : [{ type: 'text', text: t }, ...images, { type: 'text', text: lastTurnReminder }]
      resilienceTurnRevision++
      turnResilience = createTurnResilience()
      if (turnResilience) {
        const submittingTurn = turnResilience
        const submittingRevision = resilienceTurnRevision
        const submittingBlocks = lastTurnBlocks
        // Keep the public sendTurn edge synchronous. The prompt is held locally until
        // the asynchronous bridge cap admits it; a rejection never reaches the SDK.
        void admitResilientSubmission().then((admitted) => {
          // Stop or a newer human turn can land while cap admission is pending.
          // In either case this exact turn no longer owns the submission edge.
          if (closed || !turnActive || turnResilience !== submittingTurn || resilienceTurnRevision !== submittingRevision) return
          if (!admitted) { finishResilientFailure(); return }
          if (!started) runQuery({ admitted: true })
          input.push(submittingBlocks)
          armResilienceDeadline()
        }).catch(() => {
          if (!closed && turnActive && turnResilience === submittingTurn && resilienceTurnRevision === submittingRevision) finishResilientFailure()
        })
      } else {
        if (!started) runQuery({ admitted: true })
        input.push(lastTurnBlocks)
      }
    },
    // Cold-boot the query WITHOUT sending a turn — the background warmer calls this on
    // lazily-restored idle terminals so they're ready before the user clicks them.
    warm() { if (!resilienceEnabled && !started && !closed && !parking && !deaths.length) runQuery() },
    get started() { return started },
    // Set the permission mode — Claude Code's ⇧⇥ cycle. setPermissionMode is a
    // streaming control request (drives plan-mode behaviour SDK-side); the local
    // `mode` drives our PreToolUse auto-approve policy. Echo so the room syncs.
    async setMode(m) {
      if (!MODES.has(m) || closed) return
      mode = m              // gate is authoritative immediately
      scheduleSdkMode(m)    // defer the SDK control request — a mode toggle can
                            // land while a perm card is pending (hook in flight),
                            // which is exactly the re-entrancy that jams it.
      emit({ kind: 'mode', mode })
    },
    // /model is disabled in headless SDK — switch via the setModel control
    // instead, and echo a note line so both drivers see the change.
    async setModel(m) {
      // Pin the switch into opts + curModel so every subsequent query re-run (auto-restart
      // OR the re-create below) carries it.
      opts.model = m
      curModel = m
      // Fast mode is per model: switching to one without it turns it off (the bridge reads
      // session.serviceTier right after setModel and tells the room).
      if (serviceTier === 'fast' && !modelSupportsFast(m)) {
        serviceTier = 'default'
        if (opts.settings && typeof opts.settings === 'object') { const { fastMode: _drop, ...rest } = opts.settings; opts.settings = Object.keys(rest).length ? rest : undefined }
      }
      // A switch can cross the adaptive-thinking boundary in either direction
      // (Opus 5 → Haiku 4.5 and back), so re-derive it with the new model.
      applyThinkingDisplay(opts, m)
      emit({ kind: 'note', text: `model → ${m}` })
      if (!started || closed) return   // not launched yet → the first runQuery uses opts.model
      // Do NOT trust the live q.setModel: on a RESUMED streaming session it RESOLVES without
      // error but is a silent no-op (the turn keeps running the old model — Max 2026-07-02).
      // The only reliable switch is to RE-CREATE the query resuming the same session on the
      // new model (query({resume, model}) honours it — proven). Defer a mid-turn switch to
      // turn-end so we don't rip out an in-flight turn.
      if (turnActive) { pendingSwitch = true; return }
      await recreateForSwitch()
    },
    async setEffort(level) {
      if (!effortLevels.has(level) || closed) return false
      effort = level
      opts.effort = level
      emit({ kind: 'effort', level })
      if (!started) return true
      if (turnActive) { pendingSwitch = true; return true }
      await recreateForSwitch()
      return true
    },
    async listModels() {
      try {
        const ms = await q?.supportedModels?.()
        const models = projectClaudeModels(ms)
        if (models.length) modelCatalog = models
        // Structured event drives the picker; the note is a human-readable echo for the log.
        if (models.length) emit({ kind: 'models', models })
        emit({ kind: 'note', text: models.length ? `models: ${models.map((x) => x.value).join(', ')}` : 'no model list available' })
      } catch { emit({ kind: 'note', text: 'usage: /model <name>' }) }
    },
    // Stop the resident SDK query without closing the visible lane or its
    // resumable transcript. The bridge calls this only after a spawned worker's
    // result is durably emitted, then releases that worker's host-capacity lease.
    async park() {
      if (closed || parking || turnActive || abortPending || resilienceRetryPending || compacting) return false
      if (backgroundWorkHolds({ backgroundTaskCount, backgroundSince })) return false
      if (!started) return true
      parking = true
      const dying = qDone
      const oldInput = input
      input = makeInputStream()
      started = false
      if (sugTimer) { clearTimeout(sugTimer); sugTimer = null }
      try {
        if (qAc) { try { qAc.abort() } catch { /* disposal below remains authoritative */ } }
        try { oldInput.end() } catch { /* noop */ }
        try { await dying } catch { /* q.return() owns process disposal */ }
        q = null
        if (persistedSessionId) sessionId = persistedSessionId
        return !closed
      } finally {
        parking = false
      }
    },
    // Graceful interrupt (Esc / Stop) — stops the current turn but keeps the
    // session alive for the next one. ac.abort() is teardown only (end()).
    async abort() {
      if (abortPending) return
      abortPending = true
      try {
      // Swallow the SDK's redundant interrupt teardown (aborted + error_during_execution +
      // re-init) — we emit the one canonical boundary below. Set BEFORE interrupt so the
      // teardown results, which arrive async on the query loop, are caught; the timer bounds
      // the window so a genuine later turn failure still surfaces.
      const retryWasPending = resilienceRetryPending
      const retryDisposal = retryWasPending ? qDone : null
      if (turnActive || retryWasPending) {
        resilienceTurnRevision++
        // Keep the retry-pending ingress guard armed while Stop awaits the old
        // process. The revision invalidates the retry itself; the flag prevents
        // a new human turn from entering its reader-less replacement stream.
        if (!retryWasPending) resilienceRetryPending = false
        clearResilienceDeadline()
        turnResilience?.failure({ aborted: true })
        if (retryWasPending) {
          clearTimeout(restartTimer)
          restartTimer = null
          started = false
        }
        interrupting = true
        interruptingRevision = resilienceTurnRevision
        clearTimeout(interruptTimer)
        interruptTimer = setTimeout(() => { interrupting = false; interruptingRevision = null }, INTERRUPT_SWALLOW_MS)
      }
      try { await q?.interrupt?.() } catch { /* noop */ }
      // A failed query may already be inside its bounded disposal while its
      // retry owns no live SDK turn. Keep Stop's barrier open until that process
      // is actually gone so a later human turn cannot race its session lock.
      if (retryDisposal) { try { await retryDisposal } catch { /* already disposed */ } }
      if (retryWasPending) resilienceRetryPending = false
      // interrupt() stops the turn but emits NO terminal message. Without one the
      // struct stream ends on a non-terminal event, so on resume the SDK treats the
      // turn as INCOMPLETE and auto-continues it — the 2026-06-22 "zombie turn that
      // resumes itself" storm. Emit a terminal result so the turn is marked DONE +
      // persists across refresh. Guarded on turnActive to avoid a double-emit if the
      // SDK already surfaced one for the interrupt. (restored from 0.7.49)
      if (turnActive || retryWasPending) { finalizeOpenStreams(); toolStart.clear(); lastSteerAt = 0; turnActive = false; emit({ kind: 'result', subtype: 'aborted', sessionId, commandCids: settleCommands() }) }
      } finally {
        abortPending = false
      }
    },
    end() { closed = true; emitRaw.cancel?.(); clearResilienceDeadline(); clearInterval(stallTimer); clearTimeout(interruptTimer); clearTimeout(restartTimer); if (sugTimer) clearTimeout(sugTimer); input.end(); try { ac.abort() } catch { /* noop */ } },
    get sessionId() { return sessionId },
    supportsNativeCommand(name) { return nativeSlashCommands ? nativeSlashCommands.has(String(name).replace(/^\/+/, '')) : null },
    get mode() { return mode },
    get turnActive() { return turnActive },   // a turn is in flight (gates between-turns update restart — Slice 3 Contract #1)
    // Live non-ambient background tasks (update/park gates). They die with the process.
    get backgroundTaskCount() { return started ? backgroundTaskCount : 0 },
    get backgroundSince() { return started ? backgroundSince : 0 },
  }
}
