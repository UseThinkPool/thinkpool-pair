// codex-session.mjs — a structured Codex CLI session for the thinkpool bridge.
// Sibling to claude-session.mjs: SAME interface (startCodexSession →
// { sendTurn, abort, end, sessionId }) and SAME room-event contract, so the
// bridge can spawn either runtime per lane (spec §"the seam"). Uses
// `codex exec --json` (OpenAI's openai-native agent loop) by default, with a
// version-gated App Server path for streaming + interactive control.
//
// WHY NOT a translator: Codex IS the agent loop (tools + sandbox); we spawn it
// and map its --json event stream (codex-event-mapper.mjs). No API translation,
// no tool_use↔function-call loss. Auth = the HOST's `codex login` (ChatGPT,
// flat sub) by default; BYOK via env CODEX_API_KEY works too (exec-only).
//
// `codex exec` is non-interactive, so thinkpool maps its shared permission modes
// onto Codex's native sandbox + approval policy. A mode change starts a fresh
// Codex thread so the new sandbox actually takes effect; the visible transcript
// remains in thinkpool.
//
// DEFAULT ONE-SHOT-PER-TURN model: unlike Claude's long-lived query(), `codex
// exec` is one prompt → run → exit. Continuity uses the exact thread id captured
// for this lane. Compatible CLIs use one long-lived process by default;
// TP_CODEX_APP_SERVER=0 or initialization failure falls back to this path.
//
// GOTCHA (spike): `codex exec` blocks reading stdin when backgrounded
// ("Reading additional input from stdin…"). Spawn with stdin set to /dev/null.
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { buildCodexAppServerArgs, CODEX_ROOM_TOOL_TIMEOUT_SEC, codexAppServerGate, createCodexAppServer } from './codex-app-server.mjs'
import { CodexEventMapper } from './codex-event-mapper.mjs'
import { startCodexMcpHttp } from './codex-mcp-http.mjs'
import { CODEX_THINKPOOL_FIRST_TURN_PREAMBLE, buildThinkPoolTurnGuidance, createRoomContextSelector, usesFullThinkPoolReminder } from './thinkpool-room-prompt.mjs'
import { questionAnswerResponse } from './question-response.mjs'
import { codexReviewTarget, isCodexCompactCommand } from './codex-commands.mjs'
import { createCumulativeEventRelay } from './cumulative-event-relay.mjs'
import { stallDecision, stallEvent } from './turn-stall.mjs'
import { codexCatastrophicHookCliArgs } from './catastrophic-command-guard.mjs'
import { retryCodexSpawnAfterHostHeal } from './codex-host-heal.mjs'
import {
  codexNativeReasoningEffort,
  codexReasoningEfforts,
  normalizeCodexReasoningEffort,
  normalizeReasoningEffortList,
} from './reasoning-effort.mjs'

const DEFAULT_SANDBOX = 'workspace-write'
const SAFE_SANDBOXES = new Set(['read-only', 'workspace-write', 'danger-full-access'])
export const CODEX_MODE_CONFIG = {
  default:           { sandbox: 'workspace-write', approvalPolicy: 'untrusted' },
  acceptEdits:       { sandbox: 'workspace-write', approvalPolicy: 'on-request' },
  plan:              { sandbox: 'read-only',       approvalPolicy: 'never' },
  // Reviewer authority is structural, not a prompt convention. It may inspect
  // the pinned snapshot and call the bridge-owned verdict/check tools, but it
  // cannot mutate even its own worktree as an escape hatch.
  review:            { sandbox: 'read-only',       approvalPolicy: 'never' },
  bypassPermissions: { sandbox: 'danger-full-access', approvalPolicy: 'never' },
}

export const CODEX_STALL_CONTINUATION_PROMPT = [
  'The previous Codex turn was force-stopped after becoming unresponsive.',
  'Continue the same person-authored task from the current conversation and workspace state.',
  'First inspect the current workspace state and any partial work.',
  'Do not repeat commands, edits, external writes, messages, pushes, deployments, or other actions that may already have completed.',
  'Finish only the remaining work, verify the result, and report any uncertainty.',
].join(' ')

export const CODEX_STALL_RETRY_SUGGESTION = 'Continue from the current workspace state. Inspect partial work first and do not repeat completed actions.'

const codexItemMayStillAct = (item) => {
  const type = String(item?.type || '')
  return ['commandExecution', 'command_execution', 'fileChange', 'file_change', 'mcpToolCall', 'mcp_tool_call', 'webSearch', 'web_search'].includes(type)
}

export function codexConfigForMode(mode) {
  return CODEX_MODE_CONFIG[mode] || CODEX_MODE_CONFIG.default
}

export function codexDefaultCollaborationMode(model, effort) {
  if (!model) return null
  const nativeEffort = codexNativeReasoningEffort(effort)
  return {
    mode: 'default',
    settings: {
      model: String(model),
      reasoning_effort: nativeEffort,
      developer_instructions: null,
    },
  }
}

/**
 * The permission mode a FRESHLY-OPENED terminal gets when none was specified
 * (the person clicked "+ New terminal" without picking a mode). Codex defaults
 * to bypassPermissions: its workspace-write sandbox has NO network, so a
 * default-mode codex lane can't fetch / advance git metadata / push / publish
 * (the 2026-07-13 "sandbox won't let it advance Git metadata" wall) and is
 * hobbled out-of-the-box. bypass gives a person-opened codex terminal parity
 * with how Claude lanes run. Claude keeps 'default' — its permission modes don't
 * gate network. Explicit modes (a person's pick, resume's persisted entry.mode,
 * a flow lane) always override this. spawn_terminal separately pins every worker
 * to bypassPermissions as part of the autonomous-worker contract.
 */
export function defaultModeForRuntime(runtime) {
  return runtime === 'codex' || runtime === 'claude' ? 'bypassPermissions' : 'default'
}

// Bridge-owned formatting turns must use the customer's connected Codex
// runtime without entering a visible lane or inheriting its repo/tool context.
// Run in a fresh empty directory, read-only, approval-free, and ephemeral.
export async function codexOneShot({
  prompt,
  model,
  timeoutMs = 22_000,
  outputSchema,
  cwd,
  tmpDir = os.tmpdir(),
  fsImpl = fs,
  spawnImpl = spawn,
  codexHost = {},
} = {}) {
  const input = String(prompt || '').trim()
  if (!input) throw new Error('codex one-shot requires a prompt')
  const ownsCwd = !cwd
  const workDir = cwd || fsImpl.mkdtempSync(path.join(tmpDir, 'thinkpool-codex-one-shot-'))
  let schemaPath = null
  try {
    if (outputSchema) {
      schemaPath = path.join(workDir, 'output-schema.json')
      fsImpl.writeFileSync(schemaPath, `${JSON.stringify(outputSchema)}\n`, { mode: 0o600 })
    }
    const args = [
      'exec',
      '--json',
      '--ephemeral',
      '--ignore-rules',
      '--sandbox', 'read-only',
      '--skip-git-repo-check',
      '--color', 'never',
      '-c', 'approval_policy="never"',
      '-c', 'model_reasoning_effort="low"',
      ...(model ? ['-m', String(model)] : []),
      ...(schemaPath ? ['--output-schema', schemaPath] : []),
      input,
    ]
    return await retryCodexSpawnAfterHostHeal(() => new Promise((resolve, reject) => {
      let child
      let stdout = ''
      let stderr = ''
      let settled = false
      let timer
      const finish = (error, value) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        if (error) reject(error)
        else resolve(value)
      }
      try {
        child = spawnImpl('codex', args, {
          cwd: workDir,
          env: process.env,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (error) {
        finish(error)
        return
      }
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString()
        if (stdout.length > 1_000_000) stdout = stdout.slice(-1_000_000)
      })
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString()
        if (stderr.length > 2_000) stderr = stderr.slice(-2_000)
      })
      child.on('error', (error) => finish(error))
      child.on('close', (code) => {
        if (settled) return
        const messages = stdout
          .split(/\r?\n/)
          .filter(Boolean)
          .flatMap((line) => {
            try {
              const event = JSON.parse(line)
              return event?.type === 'item.completed'
                && event?.item?.type === 'agent_message'
                && typeof event.item.text === 'string'
                ? [event.item.text.trim()]
                : []
            } catch {
              return []
            }
          })
          .filter(Boolean)
        const output = messages.at(-1)
        if (code === 0 && output) finish(null, output)
        else finish(new Error(`Codex cleanup failed${code == null ? '' : ` (${code})`}${stderr.trim() ? `: ${stderr.trim().slice(-240)}` : ''}`))
      })
      timer = setTimeout(() => {
        try { child.kill('SIGTERM') } catch { /* noop */ }
        finish(new Error('Codex cleanup timed out'))
      }, Math.max(1_000, Number(timeoutMs) || 22_000))
    }), codexHost)
  } finally {
    if (ownsCwd) {
      try { fsImpl.rmSync(workDir, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  }
}

export function codexWritableDirsForSandbox(sandbox, writableDirs = []) {
  return normalizeCodexSandbox(sandbox) === 'read-only' ? [] : writableDirs
}

export function codexExtraWritableDirsForMode(mode, sandbox, writableDirs = []) {
  if (mode === 'review') return []
  return codexWritableDirsForSandbox(sandbox, writableDirs)
}

export function readCodexDefaultModel({ home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), fsImpl = fs } = {}) {
  try {
    const text = fsImpl.readFileSync(path.join(home, 'config.toml'), 'utf8')
    // Only the top-level model controls the default runtime. Stop at the first
    // table so a profile/provider's nested `model` cannot impersonate it.
    const top = text.split(/^\s*\[/m, 1)[0]
    const m = top.match(/^\s*model\s*=\s*["']([^"']+)["']\s*(?:#.*)?$/m)
    return m?.[1]?.trim() || null
  } catch { return null }
}

export function normalizeCodexServiceTier(value) {
  const tier = String(value || '').trim().toLowerCase()
  if (tier === 'priority') return 'fast'
  return tier === 'fast' || tier === 'default' ? tier : null
}

export function readCodexDefaultServiceTier({ home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), fsImpl = fs } = {}) {
  try {
    const text = fsImpl.readFileSync(path.join(home, 'config.toml'), 'utf8')
    const top = text.split(/^\s*\[/m, 1)[0]
    const match = top.match(/^\s*service_tier\s*=\s*["']([^"']+)["']\s*(?:#.*)?$/m)
    return normalizeCodexServiceTier(match?.[1])
  } catch { return null }
}

const normalizeCodexServiceTierList = (tiers) => [...new Set((Array.isArray(tiers) ? tiers : [])
  .map((tier) => normalizeCodexServiceTier(typeof tier === 'string' ? tier : tier?.id))
  .filter(Boolean))]

export function codexModelSupportsFastMode({ models = [], model } = {}) {
  const selected = (Array.isArray(models) ? models : []).find((entry) => entry?.value === model)
  return normalizeCodexServiceTierList(selected?.serviceTiers).includes('fast')
}

const codexRuntimeServiceTier = (tier) => normalizeCodexServiceTier(tier) === 'fast' ? 'priority' : normalizeCodexServiceTier(tier)

export function readCodexModels({ home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), fsImpl = fs } = {}) {
  try {
    const data = JSON.parse(fsImpl.readFileSync(path.join(home, 'models_cache.json'), 'utf8'))
    return (Array.isArray(data?.models) ? data.models : [])
      .filter((m) => m?.slug && m.visibility !== 'hide')
      .sort((a, b) => (Number(a.priority) || 999) - (Number(b.priority) || 999))
      .map((m) => ({
        value: m.slug,
        displayName: m.display_name || m.slug,
        description: m.description || '',
        reasoningEfforts: normalizeReasoningEffortList(m.supported_reasoning_levels),
        serviceTiers: normalizeCodexServiceTierList(m.service_tiers || m.additional_speed_tiers),
      }))
  } catch { return [] }
}

export function codexModelsFromNativeList(models = []) {
  return (Array.isArray(models) ? models : [])
    .filter((model) => model?.model && model.hidden !== true)
    .map((model) => ({
      value: model.model,
      displayName: model.displayName || model.model,
      description: model.description || '',
      reasoningEfforts: normalizeReasoningEffortList(
        (model.supportedReasoningEfforts || []).map((item) => item?.reasoningEffort || item),
      ),
      serviceTiers: normalizeCodexServiceTierList(model.additionalSpeedTiers),
      // Codex marks the model this account's plan opens on by default.
      ...(model.isDefault === true ? { isDefault: true } : {}),
    }))
}

// models_cache.json is a useful offline fallback, but it is not the native
// account authority: Codex can advertise a rollout through model/list before
// refreshing that file. Resolve the live catalog once during bridge startup so
// every restored and newly opened lane receives the same current model set.
export async function loadCodexModelCatalog({
  cwd = process.cwd(),
  env = process.env,
  home = env.CODEX_HOME || path.join(os.homedir(), '.codex'),
  fsImpl = fs,
  appServerFactory = createCodexAppServer,
  timeoutMs = 10000,
  settleMs = 1000,
  maxAttempts = 3,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const fallback = readCodexModels({ home, fsImpl })
  let client = null
  try {
    client = appServerFactory({ cwd, env, initializeTimeoutMs: timeoutMs })
    await client.start()
    let best = null
    let lastError = null
    const attempts = Math.max(2, Number(maxAttempts) || 3)
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const response = await client.request('model/list', { includeHidden: false }, timeoutMs)
        const models = codexModelsFromNativeList(response?.data)
        if (!best || models.length >= best.length) best = models
      } catch (error) {
        lastError = error
      }
      if (attempt + 1 < attempts) await sleepImpl(Math.max(0, Number(settleMs) || 0))
    }
    if (!best) throw lastError || new Error('native catalog returned no response')
    return {
      models: best,
      source: 'model/list',
      attempts,
      ...(lastError ? { reason: lastError?.message || String(lastError) } : {}),
    }
  } catch (error) {
    return { models: fallback, source: 'disk-cache', reason: error?.message || String(error) }
  } finally {
    try { client?.end() } catch { /* best-effort probe teardown */ }
  }
}

const rolloutPathCache = new Map()

function codexRolloutPath(sessionId, { home, fsImpl }) {
  if (!sessionId) return null
  const cacheKey = `${home}\0${sessionId}`
  const cached = rolloutPathCache.get(cacheKey)
  if (cached) return cached
  const root = path.join(home, 'sessions')
  try {
    const suffix = `${sessionId}.jsonl`
    const hit = fsImpl.readdirSync(root, { recursive: true, withFileTypes: true })
      .find((entry) => entry.isFile() && entry.name.endsWith(suffix))
    if (!hit) return null
    const found = path.join(hit.parentPath || hit.path || root, hit.name)
    rolloutPathCache.set(cacheKey, found)
    return found
  } catch { return null }
}

// A stopped App Server turn can publish its thread id before Codex has written
// even the session_meta row. If the bridge restarts in that window, both
// thread/resume and `codex exec resume` reject the zero-byte rollout. Missing
// files remain "unknown" (Codex may resolve them through another store), but a
// rollout we can prove is empty is never resumable.
export function codexThreadCanResume(sessionId, {
  home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
  fsImpl = fs,
} = {}) {
  if (!sessionId) return false
  const file = codexRolloutPath(sessionId, { home, fsImpl })
  if (!file) return true
  try { return Number(fsImpl.statSync(file).size) > 0 }
  catch { return true }
}

// `codex exec --json` exposes lifetime thread totals on `turn.completed`. Those
// totals are useful for billing, but they are NOT context occupancy: an agentic
// turn can make hundreds of cached model calls and process many context windows.
// The native rollout's final token_count record carries both the exact last
// request and Codex's usable window, so read only a bounded tail of that file.
export function readCodexThreadUsage(sessionId, {
  home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
  fsImpl = fs,
  tailBytes = 4 * 1024 * 1024,
} = {}) {
  const file = codexRolloutPath(sessionId, { home, fsImpl })
  if (!file) return null
  let fd
  try {
    const size = Number(fsImpl.statSync(file).size) || 0
    const length = Math.min(size, Math.max(64 * 1024, tailBytes))
    const buf = Buffer.alloc(length)
    fd = fsImpl.openSync(file, 'r')
    fsImpl.readSync(fd, buf, 0, length, size - length)
    const lines = buf.toString('utf8').split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      let row
      try { row = JSON.parse(lines[i]) } catch { continue }
      if (row?.payload?.type !== 'token_count' || !row.payload.info) continue
      const info = row.payload.info
      const last = info.last_token_usage || {}
      const total = info.total_token_usage || {}
      const used = Number(last.total_tokens)
      const max = Number(info.model_context_window)
      if (!Number.isFinite(used) || used < 0 || !Number.isFinite(max) || max <= 0) return null
      return {
        context: { used: Math.floor(used), max: Math.floor(max) },
        total: {
          input_tokens: Math.max(0, Number(total.input_tokens) || 0),
          cached_input_tokens: Math.max(0, Number(total.cached_input_tokens) || 0),
          output_tokens: Math.max(0, Number(total.output_tokens) || 0),
        },
        rateLimits: row.payload.rate_limits || null,
      }
    }
  } catch { return null }
  finally { if (fd != null) { try { fsImpl.closeSync(fd) } catch { /* noop */ } } }
  return null
}

// App Server publishes the authoritative current-window count during native
// compaction (and while turns run). Its field names differ from the rollout
// token_count rows, so normalize both sources to the one snapshot shape used by
// CodexEventMapper and the bridge context meter.
export function codexUsageSnapshotFromAppServer(tokenUsage) {
  const used = Number(tokenUsage?.last?.totalTokens)
  const max = Number(tokenUsage?.modelContextWindow)
  if (!Number.isFinite(used) || used < 0 || !Number.isFinite(max) || max <= 0) return null
  const total = tokenUsage?.total || {}
  return {
    context: { used: Math.floor(used), max: Math.floor(max) },
    total: {
      input_tokens: Math.max(0, Number(total.inputTokens) || 0),
      cached_input_tokens: Math.max(0, Number(total.cachedInputTokens) || 0),
      output_tokens: Math.max(0, Number(total.outputTokens) || 0),
    },
    rateLimits: tokenUsage?.rateLimits || null,
  }
}

export function normalizeCodexSandbox(value) {
  return SAFE_SANDBOXES.has(value) ? value : DEFAULT_SANDBOX
}

export function codexPublishAccess({ cwd, env = process.env, tmpdir = os.tmpdir(), execFile = execFileSync } = {}) {
  const writableDirs = []
  try {
    const raw = String(execFile('git', ['rev-parse', '--git-common-dir'], { cwd, encoding: 'utf8' }) || '').trim()
    if (raw) {
      const commonDir = path.resolve(cwd, raw)
      const workspace = path.resolve(cwd)
      if (commonDir !== workspace && !commonDir.startsWith(workspace + path.sep)) writableDirs.push(commonDir)
    }
  } catch { /* non-git cwd: Codex already uses --skip-git-repo-check */ }
  return {
    writableDirs,
    env: {
      ...env,
      // Auth still comes read-only from ~/.npmrc; only cache writes move to a
      // lane-safe temp location.
      NPM_CONFIG_CACHE: path.join(tmpdir, 'thinkpool-npm-cache'),
    },
  }
}

export const CODEX_ROOM_CASCADE_REMINDER = 'thinkpool ROOM ROLE ENFORCEMENT: obey the authoritative TERMINAL ROLE and shared work-routing contract. Internal Codex collaboration workers and hidden in-process subagents are not thinkpool terminals. Use open_main_terminal or spawn_terminal only when the role and runtime policy permit it. Leaf, worker, Side, and managed Flow lanes work directly and must not delegate.'
export function buildCodexPrompt({ text, terminalRolePrompt, rolePrompt, roomContext, firstTurn = false, promptIndex = 0, forceFullReminder = false, turnCause = null }) {
  const context = typeof roomContext === 'function' ? roomContext() : roomContext
  const fullReminder = usesFullThinkPoolReminder({ promptIndex, forceFull: forceFullReminder, turnCause })
  const additions = [
    firstTurn ? CODEX_THINKPOOL_FIRST_TURN_PREAMBLE : '',
    fullReminder ? terminalRolePrompt : '',
    buildThinkPoolTurnGuidance({ text, promptIndex, forceFull: forceFullReminder, turnCause }),
    fullReminder ? (rolePrompt || CODEX_ROOM_CASCADE_REMINDER) : '',
    context,
  ].map((v) => String(v || '').trim()).filter(Boolean)
  if (!additions.length) return String(text ?? '')
  return `<thinkpool-context>\n${additions.join('\n\n')}\n</thinkpool-context>\n\n${String(text ?? '')}`
}

export function buildCodexExecArgs({ sessionId, model, serviceTier, effort, sandbox, approvalPolicy = 'untrusted', providerConfig, mcpUrl, writableDirs = [], images = [], prompt }) {
  const safeSandbox = normalizeCodexSandbox(sandbox)
  const args = [...codexCatastrophicHookCliArgs(), ...(sessionId
    // `codex exec resume` has no --sandbox option and does NOT retain the fresh
    // exec's sandbox: without an explicit override Codex falls back to its
    // workspace profile (network=false). That silently removes the loopback
    // thinkpool MCP and blocks git metadata/network on turn two. Reassert the
    // selected posture on every resume. Codex exposes a dedicated resume flag
    // for full access; restricted modes ride the equivalent config override.
    ? [
        'exec', 'resume', '--json', '--skip-git-repo-check',
        ...(safeSandbox === 'danger-full-access'
          ? ['--dangerously-bypass-approvals-and-sandbox']
          : ['-c', `sandbox_mode="${safeSandbox}"`]),
      ]
    : ['exec', '--json', '--sandbox', safeSandbox, '--skip-git-repo-check'])]
  if (model) args.push('-m', model)
  const nativeServiceTier = normalizeCodexServiceTier(serviceTier)
  if (nativeServiceTier) {
    args.push('-c', `service_tier=${JSON.stringify(nativeServiceTier)}`)
    if (nativeServiceTier === 'fast') args.push('-c', 'features.fast_mode=true')
  }
  args.push('-c', `approval_policy="${approvalPolicy}"`)
  const nativeEffort = codexNativeReasoningEffort(effort)
  if (nativeEffort) args.push('-c', `model_reasoning_effort="${nativeEffort}"`)
  if (providerConfig) args.push('-c', providerConfig)
  // `resume` retains the roots selected by the fresh rollout and does not
  // accept --add-dir itself. Supply these only when creating the thread.
  if (!sessionId) for (const dir of writableDirs) args.push('--add-dir', dir)
  // Per-lane override only: never mutate the person's global Codex config.
  if (mcpUrl) {
    args.push('-c', `mcp_servers.thinkpool.url=${JSON.stringify(mcpUrl)}`)
    // Room tools are part of the thinkpool execution contract, not optional
    // enrichment. A failed handshake must abort this invocation so Codex
    // cannot continue after spawn_terminal vanished from its callable set.
    args.push('-c', 'mcp_servers.thinkpool.required=true')
    args.push('-c', `mcp_servers.thinkpool.tool_timeout_sec=${CODEX_ROOM_TOOL_TIMEOUT_SEC}`)
  }
  // Both fresh `exec` and `exec resume` accept repeatable --image flags. Only
  // bridge-derived absolute paths reach this layer; relative values are ignored
  // so a future caller cannot silently change the child's path interpretation.
  let hasNativeImages = false
  for (const imagePath of images) {
    if (!path.isAbsolute(String(imagePath || ''))) continue
    args.push('--image', String(imagePath))
    hasNativeImages = true
  }
  // Codex CLI defines --image as a variadic option. Without an option
  // terminator it consumes the positional prompt (and, on resume, the thread
  // id), then exits because stdin is intentionally /dev/null in the bridge.
  if (hasNativeImages) args.push('--')
  if (sessionId) args.push(sessionId)
  args.push(String(prompt ?? ''))
  return args
}

// `codex exec` can fail before it has created or resumed a native turn when a
// required MCP client loses the App Server -> exec handoff race. Retrying is
// safe only when stderr proves session initialization failed AND the JSONL
// stream contains no turn/item activity. A silent process or a generic exit is
// delivery-uncertain and must never replay the person's prompt automatically.
export function codexExecFailedBeforeTurn({ stderr = '', eventTypes = [] } = {}) {
  const types = Array.isArray(eventTypes) ? eventTypes.map((type) => String(type || '')) : []
  if (types.some((type) => type && type !== 'thread.started')) return false
  const message = String(stderr || '')
  return /timed out handshaking with MCP server/i.test(message)
    || (/thread\/resume failed/i.test(message) && /failed to initialize session/i.test(message))
}

const CODEX_DESTRUCTIVE = /\brm\s+\S|\brmdir\s+\S|\bgit\s+(push\s+(-f|--force)|reset\s+--hard|clean\s+-[a-z]*f)|\bdrop\s+(table|database)\b|\b(mkfs|dd)\b|\bsudo\b|>\s*\/dev\/|\bchmod\s+-R|\bchown\s+-R|\bkillall\b|\btruncate\b/i

export function codexApprovalCard(method, params = {}, item = null) {
  const id = String(params.approvalId || params.itemId || `${params.turnId || 'turn'}:${method}`)
  if (method === 'item/tool/requestUserInput') {
    const questions = Array.isArray(params.questions) ? params.questions : []
    return {
      id,
      toolName: 'AskUserQuestion',
      input: { questions },
      risk: 'ask',
      questions,
      asker: 'Codex',
      answerFormat: 'codex',
      ...(Number.isFinite(params.autoResolutionMs) && params.autoResolutionMs > 0
        ? { autoResolutionMs: params.autoResolutionMs }
        : {}),
    }
  }
  if (method === 'item/commandExecution/requestApproval') {
    const command = params.command || item?.command || ''
    return {
      id,
      toolName: 'Bash',
      input: { command, cwd: params.cwd || item?.cwd || '', ...(params.reason ? { reason: params.reason } : {}) },
      risk: CODEX_DESTRUCTIVE.test(command) ? 'high' : 'medium',
    }
  }
  if (method === 'item/fileChange/requestApproval') {
    const changes = Array.isArray(item?.changes) ? item.changes : []
    const first = changes[0] || {}
    const toolName = changes.length > 1 ? 'MultiEdit' : first.kind === 'add' ? 'Write' : 'Edit'
    return {
      id,
      toolName,
      input: changes.length > 1
        ? { edits: changes.map((change) => ({ file_path: change.path || '', path: change.path || '', kind: change.kind || 'update' })), ...(params.reason ? { reason: params.reason } : {}) }
        : { file_path: first.path || params.grantRoot || '', path: first.path || params.grantRoot || '', kind: first.kind || 'update', ...(params.reason ? { reason: params.reason } : {}) },
      risk: 'medium',
    }
  }
  return null
}

export function codexApprovalResponse(decision) {
  return { decision: decision === 'always' ? 'acceptForSession' : decision === 'allow' ? 'accept' : 'decline' }
}

export function codexUserInputResponse(result, questions = []) {
  return questionAnswerResponse(result, questions)
}

function appServerItemForMapper(item) {
  if (!item || typeof item !== 'object') return item
  const common = { ...item }
  switch (item.type) {
    case 'agentMessage': return { ...common, type: 'agent_message' }
    case 'commandExecution': return { ...common, type: 'command_execution', aggregated_output: item.aggregatedOutput || '', exit_code: item.exitCode }
    case 'fileChange': return { ...common, type: 'file_change' }
    case 'webSearch': return { ...common, type: 'web_search' }
    case 'mcpToolCall': return { ...common, type: 'mcp_tool_call', arguments: item.arguments || {}, result: item.result, error: item.error }
    case 'reasoning': return { ...common, type: 'reasoning', text: [...(item.summary || []), ...(item.content || [])].join('\n') }
    default: return common
  }
}

/**
 * Start a structured Codex session. Mirrors startClaudeSession's contract.
 * @param {object} o
 * @param {string} o.cwd           work directory for the codex exec (a git repo)
 * @param {string} [o.model]       model id (e.g. 'gpt-5.6-sol'); passed via -m
 * @param {string} [o.resume]      captured Codex thread id to resume after bridge restart
 * @param {object} [o.env]         env for the child (e.g. CODEX_API_KEY for BYOK)
 * @param {string} [o.sandbox]     'read-only' | 'workspace-write' | 'danger-full-access' (default workspace-write)
 * @param {(evt)=>void} o.onEvent  receives normalized room-events
 * @param {(req)=>Promise<string>} [o.requestPermission] shared room permission-card callback
 * @param {string} [o.providerConfig] optional -c overrides / provider block (M2: from the provider registry)
 * @returns {{ sendTurn(text, options?), park(), abort(), end(), readonly sessionId }}
 */
export function startCodexSession({ cwd, model, models = [], serviceTier: initialServiceTier = null, effort: initialEffort = 'high', resume, env, sandbox, mode = 'default', onEvent, onCommandComplete, providerConfig, terminalRolePrompt, rolePrompt, roomContext, mcpServers, prepareCwd = null, requestPermission, appServerGate = codexAppServerGate, appServerFactory = createCodexAppServer, mcpHttpFactory = startCodexMcpHttp, spawnImpl = spawn, admitStart = null, stallOptions = {}, codexHost = {} }) {
  let activeMode = CODEX_MODE_CONFIG[mode] ? mode : 'default'
  let modeConfig = codexConfigForMode(activeMode)
  sandbox = normalizeCodexSandbox(sandbox || modeConfig.sandbox)
  const publishAccess = codexPublishAccess({ cwd, env: { ...process.env, ...(env || {}) } })
  const childEnv = publishAccess.env
  const requestedResume = resume || null
  const resumeUsable = !requestedResume || codexThreadCanResume(requestedResume, {
    home: childEnv.CODEX_HOME || path.join(os.homedir(), '.codex'),
  })
  let sessionId = resumeUsable ? requestedResume : null
  let turnNo = sessionId ? 1 : 0
  let userPromptNo = 0
  let forceFullReminder = true
  const selectRoomContext = createRoomContextSelector(roomContext)
  let child = null
  let aborted = false
  let ended = false
  let turnActive = false
  // Codex can accept a room turn and then emit nothing while App Server is
  // booting or an upstream model call is retrying. The room's generic roster
  // clock can label that lane "stalled", but only the owning transport can
  // surface an honest in-pane status and safely interrupt/replay the exact
  // logical prompt. Keep this lifecycle parallel to Claude's shared watchdog.
  const stallNow = typeof stallOptions.now === 'function' ? stallOptions.now : Date.now
  const stallSetInterval = typeof stallOptions.setInterval === 'function' ? stallOptions.setInterval : setInterval
  const stallClearInterval = typeof stallOptions.clearInterval === 'function' ? stallOptions.clearInterval : clearInterval
  const STALL_MS = Number.isFinite(stallOptions.stallMs)
    ? Math.max(1, Number(stallOptions.stallMs))
    : Math.max(30000, parseInt(childEnv.TP_STALL_MS, 10) || 90000)
  const FORCE_STOP_MS = Number.isFinite(stallOptions.forceStopMs)
    ? Math.max(STALL_MS, Number(stallOptions.forceStopMs))
    : Math.max(STALL_MS * 3, parseInt(childEnv.TP_FORCE_STOP_MS, 10) || 300000)
  const LONG_REASONING_FORCE_STOP_MS = Number.isFinite(stallOptions.longReasoningForceStopMs)
    ? Math.max(FORCE_STOP_MS, Number(stallOptions.longReasoningForceStopMs))
    : Math.max(FORCE_STOP_MS, parseInt(childEnv.TP_LONG_REASONING_FORCE_STOP_MS, 10) || 20 * 60 * 1000)
  const STALL_INTERVAL_MS = Number.isFinite(stallOptions.intervalMs)
    ? Math.max(1, Number(stallOptions.intervalMs))
    : 5000
  let lastEvtTs = stallNow()
  let stalledSent = false
  let stallRetried = false
  let stallRetryRequested = false
  let stallGiveupRequested = false
  // True only while the current logical attempt is still in bridge-owned
  // bootstrap. It flips before writing a turn/start request or spawning exec.
  // Absence of provider output is not proof that a prompt was not delivered.
  let stallReplaySafe = true
  let activeStallRecoveryAttempt = 0
  let awaitingUser = 0
  let stallTimer = null
  let activeModel = model || null
  const accountModelIds = new Set((Array.isArray(models) ? models : [])
    .map((entry) => typeof entry === 'string' ? entry : entry?.value || entry?.slug)
    .filter(Boolean))
  let activeServiceTier = normalizeCodexServiceTier(initialServiceTier)
  if (activeServiceTier === 'fast' && !codexModelSupportsFastMode({ models, model: activeModel })) activeServiceTier = 'default'
  const availableEfforts = () => codexReasoningEfforts({ models, model: activeModel })
  let activeEffort = normalizeCodexReasoningEffort(initialEffort, { models, model: activeModel })
  const forceStopMsForActiveEffort = () => ['max', 'ultra'].includes(activeEffort)
    ? LONG_REASONING_FORCE_STOP_MS
    : FORCE_STOP_MS
  let latestUsageSnapshot = sessionId ? readCodexThreadUsage(sessionId) : null
  let mcpHttpPromise = null
  const appServerGateResult = appServerGate({ env: childEnv })
  let appServerDisabled = !appServerGateResult.enabled
  let appServer = null
  let appServerThreadReady = false
  const retiredAppServers = new WeakSet()
  let activeTurnId = null
  let compactStartWaiter = null
  let compactActive = false
  // App Server notifications are asynchronous to turn/completed. In production a
  // stopped turn emitted its durable `aborted` boundary, then delivered a queued
  // item/started 89ms later and a Bash result 159.9s after that. Without a native
  // turn fence those late rows resurrected the lane after Stop. Keep a bounded set
  // of closed native turns and accept turn-scoped traffic only for the one active id.
  const closedAppServerTurnIds = new Set()
  const appServerItems = new Map()
  const inFlightTools = new Set()
  const streamedAgentItems = new Map() // item id → { cid, text }
  let steerChain = Promise.resolve()
  // serialize turns: one exec at a time
  let chain = Promise.resolve()
  const queue = []
  let activeCommandReceipt = null
  const unstartedCommandCids = new Set()

  // Synthetic watchdog chrome must not count as provider activity, otherwise
  // its 90s status would reset the silence clock and postpone the 5m recovery.
  // Everything on the normal relay path is real transport/session activity and
  // immediately clears the one-shot stalled banner.
  const emitRaw = createCumulativeEventRelay((event) => { try { onEvent?.(event) } catch { /* consumer isolation */ } })
  const touchActivity = () => { lastEvtTs = stallNow(); stalledSent = false }
  const relayEvent = (event) => {
    touchActivity()
    if (event.kind === 'result') {
      // One native turn can include several acknowledged turn/steer requests.
      // An internal turn or a queued, unstarted request must never consume the
      // next human receipt merely because its result arrived first.
      const cids = new Set(activeCommandReceipt?.completed ? [] : (activeCommandReceipt?.cids || []))
      if (activeCommandReceipt) activeCommandReceipt.completed = true
      if (event.subtype === 'aborted' && aborted) {
        for (const cid of unstartedCommandCids) cids.add(cid)
        unstartedCommandCids.clear()
      }
      event = { ...event, commandCids: [...cids] }
    }
    emitRaw(event)
  }
  relayEvent.cancel = () => emitRaw.cancel()
  const mapper = new CodexEventMapper({
    onEvent: relayEvent,
    model: model || null,
    usageSnapshotForSession: (id) => {
      const snapshot = readCodexThreadUsage(id)
      if (snapshot) latestUsageSnapshot = snapshot
      return snapshot || latestUsageSnapshot
    },
  })

  // The bridge samples `session.turnActive` synchronously inside onEvent to
  // announce the roster's busy edge. Codex transports report their terminal
  // boundary before their surrounding promise/process cleanup runs, so clearing
  // turnActive only in `finally`/`close` publishes one last stale `busy: true`
  // announce with no later event to correct it. A tab refocus re-announcement
  // eventually healed the roster, but until then the room stayed on "thinking".
  // Settle at the event boundary itself for every Codex transport.
  const flushStreamedAgentItems = () => {
    const pending = [...streamedAgentItems.values()]
    streamedAgentItems.clear()
    for (const state of pending) {
      if (!state.text) continue
      relayEvent({ kind: 'assistant', blocks: [{ type: 'text', text: state.text }], parentToolUseId: null, replacesCid: state.cid })
    }
  }
  const pushMappedEvent = (event) => {
    if (event?.type === 'turn.completed' || event?.type === 'turn.failed') {
      flushStreamedAgentItems()
      turnActive = false
    }
    mapper.push(event)
  }
  const emitTurnBoundary = (event) => {
    flushStreamedAgentItems()
    turnActive = false
    relayEvent(event)
  }

  const armTurnLiveness = ({ retry = false, recoveryAttempt = 0 } = {}) => {
    turnActive = true
    lastEvtTs = stallNow()
    stalledSent = false
    stallRetryRequested = false
    stallGiveupRequested = false
    stallReplaySafe = true
    activeStallRecoveryAttempt = Math.max(0, Number(recoveryAttempt) || 0)
    if (!retry) stallRetried = false
  }

  const note = (text) => relayEvent({ kind: 'note', text })

  const closeAppServerTurn = (turnId = activeTurnId) => {
    const id = String(turnId || '')
    if (!id) return
    closedAppServerTurnIds.add(id)
    while (closedAppServerTurnIds.size > 64) closedAppServerTurnIds.delete(closedAppServerTurnIds.values().next().value)
  }

  const appServerTurnIsCurrent = (params = {}) => {
    const turnId = String(params.turnId || '')
    return !!turnId && !ended && !aborted && !closedAppServerTurnIds.has(turnId) && turnId === String(activeTurnId || '')
  }
  if (requestedResume && !resumeUsable) {
    queueMicrotask(() => note('The stopped Codex turn had no resumable context; continuing in a fresh thread.'))
  }
  if (!['0', 'false', 'off'].includes(String(childEnv.TP_CODEX_APP_SERVER || '').trim().toLowerCase()) && !appServerGateResult.enabled) {
    queueMicrotask(() => note(`Codex App Server disabled: ${appServerGateResult.reason}`))
  }

  async function ensureMcpHttp() {
    const thinkpool = mcpServers?.thinkpool
    if (!thinkpool) return null
    if (!mcpHttpPromise) mcpHttpPromise = mcpHttpFactory({ sdkServer: thinkpool })
    return mcpHttpPromise
  }

  function appServerNotification(method, params = {}) {
    if (method === 'thread/tokenUsage/updated') {
      if (params.threadId && sessionId && String(params.threadId) !== String(sessionId)) return
      // Token usage is native transport progress even though ordinary turns do
      // not render every update. Ignoring it made the room-visible event clock
      // look silent while Max reasoning was still advancing, so the five-minute
      // watchdog killed a healthy App Server turn.
      if (turnActive || compactActive) touchActivity()
      const snapshot = codexUsageSnapshotFromAppServer(params.tokenUsage)
      if (!snapshot) return
      latestUsageSnapshot = snapshot
      // Ordinary turns publish one settled meter at turn/completed. Native
      // compaction is not an ordinary sendTurn, so this notification is its only
      // immediate post-summary meter and must reach every connected room client.
      if (compactActive) {
        const { used, max } = snapshot.context
        relayEvent({ kind: 'usage', ctx: { used, max, pct: Math.min(100, Math.max(0, Math.round((used / max) * 100))), over: used > max, model: activeModel } })
      }
      return
    }
    if (method === 'turn/started' && params.turn?.id) {
      const turnId = String(params.turn.id)
      if (ended || aborted) { closeAppServerTurn(turnId); return }
      if (compactStartWaiter) {
        const waiter = compactStartWaiter
        compactStartWaiter = null
        waiter.resolve(turnId)
        return
      }
      if (!activeTurnId) activeTurnId = turnId
      touchActivity()
      return
    }
    // Every mapped App Server notification below is turn-scoped in the tested
    // protocol and carries turnId. Fail closed on missing, stale, completed, or
    // interrupted ids so a provider's buffered stdout cannot reopen a closed turn.
    if ((method === 'turn/plan/updated' || method === 'item/agentMessage/delta' || method === 'item/started' || method === 'item/completed' || method === 'error') && !appServerTurnIsCurrent(params)) return
    touchActivity()
    if (method === 'turn/plan/updated') {
      const todos = (Array.isArray(params.plan) ? params.plan : []).map(({ step, status }) => ({
        content: step || '',
        activeForm: step || '',
        status: status === 'inProgress' ? 'in_progress' : status === 'completed' ? 'completed' : 'pending',
      })).filter((todo) => todo.content)
      relayEvent({ kind: 'assistant', blocks: [{ type: 'tool_use', id: `codex-plan:${params.turnId || 'active'}`, name: 'TodoWrite', input: { todos } }], parentToolUseId: null })
      return
    }
    if (method === 'item/agentMessage/delta') {
      if (!params.delta) return
      const itemId = params.itemId || `turn:${params.turnId || activeTurnId || 'active'}`
      const state = streamedAgentItems.get(itemId) || { cid: `codex-stream:${sessionId || 'thread'}:${itemId}`, text: '' }
      state.text += String(params.delta)
      streamedAgentItems.set(itemId, state)
      // Cumulative transient snapshot. The bridge broadcasts this chrome event
      // without assigning transcript seq/archive rows; room.jsx replaces the
      // stable cid in place. item/completed emits one durable assistant row.
      relayEvent({ kind: 'assistant_stream', cid: state.cid, text: state.text, itemId, streaming: true })
      return
    }
    if (method === 'item/started' || method === 'item/completed') {
      const raw = params.item
      if (!raw) return
      if (method === 'item/started') {
        appServerItems.set(raw.id, raw)
        if (raw.id && codexItemMayStillAct(raw)) inFlightTools.add(raw.id)
      }
      if (method === 'item/completed') {
        if (raw.id) inFlightTools.delete(raw.id)
        appServerItems.set(raw.id, raw)
        if (raw.type === 'agentMessage' && streamedAgentItems.has(raw.id)) {
          const state = streamedAgentItems.get(raw.id)
          streamedAgentItems.delete(raw.id)
          relayEvent({ kind: 'assistant', blocks: [{ type: 'text', text: raw.text || state.text }], parentToolUseId: null, replacesCid: state.cid })
          return
        }
      }
      pushMappedEvent({ type: method === 'item/started' ? 'item.started' : 'item.completed', item: appServerItemForMapper(raw) })
      return
    }
    if (method === 'error') {
      const message = params.error?.message || params.message || 'codex app-server error'
      pushMappedEvent({ type: 'error', message })
    }
  }

  async function appServerRequest(method, params = {}) {
    // A request racing Stop must never raise a fresh room card after the turn's
    // durable boundary. Respond with the protocol's ordinary denial shape so the
    // native runtime can settle without reopening any thinkpool state.
    if (!appServerTurnIsCurrent(params)) {
      if (method === 'item/tool/requestUserInput') return { answers: {} }
      return { decision: 'decline' }
    }
    const card = codexApprovalCard(method, params, appServerItems.get(params.itemId))
    if (!card) throw new Error(`Unsupported Codex App Server request: ${method}`)
    // Missing/broken room permission plumbing denies safely. App Server expects
    // an ordinary response even for denial; an RPC error can strand the turn.
    let decision = 'deny'
    awaitingUser++
    try { decision = await requestPermission?.(card) } catch { /* deny */ }
    finally {
      awaitingUser = Math.max(0, awaitingUser - 1)
      // Give the resumed model call a fresh watchdog window. Human think time
      // is intentionally excluded and must not force-stop the turn next tick.
      touchActivity()
    }
    if (method === 'item/tool/requestUserInput') return codexUserInputResponse(decision, card.questions)
    return codexApprovalResponse(decision)
  }

  async function ensureAppServer() {
    if (appServerDisabled) return false
    if (appServer?.alive === false) {
      appServerThreadReady = false
      appServerDisabled = true
      return false
    }
    if (appServer && appServerThreadReady) return true
    let peer
    try { peer = await ensureMcpHttp() }
    catch (error) { note(`thinkpool peer tools unavailable: ${error?.message || error}`) }
    try {
      if (!appServer) {
        const server = appServerFactory({
          cwd,
          env: childEnv,
          args: buildCodexAppServerArgs({ providerConfig, mcpUrl: peer?.url, writableDirs: codexExtraWritableDirsForMode(activeMode, sandbox, publishAccess.writableDirs), serviceTier: activeServiceTier }),
          onNotification: appServerNotification,
          onServerRequest: appServerRequest,
          codexHost: { ...codexHost, log: note },
          onClose: (error) => {
            if (ended || appServerDisabled || retiredAppServers.has(server)) return
            appServerThreadReady = false
            appServerDisabled = true
            note(`Codex App Server closed; later turns will use codex exec: ${error?.message || error}`)
          },
        })
        appServer = server
        await appServer.start()
        touchActivity()
      }
      sessionId = await appServer.startThread({
        threadId: turnNo > 0 ? sessionId : null,
        cwd,
        model: activeModel,
        serviceTier: codexRuntimeServiceTier(activeServiceTier),
        sandbox,
        approvalPolicy: modeConfig.approvalPolicy,
        // Codex gates request_user_input by INTERNAL collaboration
        // mode. Enable it for Default mode on this thread without changing the
        // independent thinkpool sandbox / approval posture above.
        config: { 'features.default_mode_request_user_input': true },
      })
      touchActivity()
      // App Server reports thread/start before its per-thread MCP clients finish
      // initializing. Starting the first turn in that gap snapshots a toolset
      // without thinkpool even though the server becomes ready milliseconds later.
      // Hold the turn boundary until the room MCP is actually ready; a timeout or
      // startup failure drops into the required-MCP codex exec fallback below.
      if (peer?.url) {
        await appServer.waitForMcpServer({ threadId: sessionId, name: 'thinkpool' })
        touchActivity()
      }
      appServerThreadReady = true
      pushMappedEvent({ type: 'thread.started', thread_id: sessionId })
      return true
    } catch {
      // Fallback is safe only here: no turn/start request has been accepted, so
      // there is no possibility of running the same prompt twice.
      appServerDisabled = true
      try { appServer?.end() } catch { /* noop */ }
      appServer = null
      appServerThreadReady = false
      return false
    }
  }

  function stopStalledTransport({ force = false } = {}) {
    const server = appServer
    const turnId = activeTurnId

    if (server && force) {
      // A second stall is terminal. End the resident process, not merely its
      // turn: an interrupt whose completion notification is itself wedged would
      // otherwise leave `chain` unresolved and silently queue every later send.
      closeAppServerTurn(turnId)
      appServerDisabled = true
      appServerThreadReady = false
      try { server.end() } catch { /* noop */ }
      if (appServer === server) appServer = null
    } else if (server && turnId) {
      // Fence the old native id before interrupting so buffered deltas/tool rows
      // cannot cross into the retried logical turn.
      closeAppServerTurn(turnId)
      Promise.resolve(server.interrupt({ threadId: sessionId, turnId })).catch(() => {
        // An interrupt rejected before delivery: tear down the uncertain control
        // channel. The current pump will use the exec fallback for its one retry.
        appServerDisabled = true
        appServerThreadReady = false
        try { server.end() } catch { /* noop */ }
        if (appServer === server) appServer = null
      })
    } else if (server) {
      // The stall happened during cold App Server / MCP bootstrap, before a
      // native turn id existed. Closing that process makes the pending startup
      // reject; ensureAppServer then returns false and the same prompt gets its
      // bounded retry through codex exec.
      appServerDisabled = true
      appServerThreadReady = false
      try { server.end() } catch { /* noop */ }
      if (appServer === server) appServer = null
    }

    if (child) {
      const stalledChild = child
      try { stalledChild.kill('SIGTERM') } catch { /* noop */ }
      setTimeout(() => {
        if (child === stalledChild) { try { stalledChild.kill('SIGKILL') } catch { /* noop */ } }
      }, 1500)
    }
  }

  stallTimer = stallSetInterval(() => {
    const quietMs = stallNow() - lastEvtTs
    const action = stallDecision({
      turnActive,
      awaitingUser,
      quietMs,
      stallMs: STALL_MS,
      forceStopMs: forceStopMsForActiveEffort(),
      stalledSent,
      stallRetried,
    })
    if (action === 'none') return

    // Do not emit the generic "retrying the turn" copy when native delivery is
    // already uncertain; that would promise the exact unsafe action we refuse.
    if (action === 'retry' && !stallReplaySafe) {
      stallGiveupRequested = true
      stallRetryRequested = false
      if (activeStallRecoveryAttempt > 0) {
        emitRaw({ kind: 'error', recoverable: true, message: 'The safe recovery continuation also stopped responding. The original prompt was not replayed again. Switch to another model or provider, then continue from the current workspace state.' })
        emitRaw({ kind: 'suggestion', text: CODEX_STALL_RETRY_SUGGESTION })
      } else if (inFlightTools.size > 0) {
        emitRaw({ kind: 'error', recoverable: true, message: 'Codex stopped responding while a tool was still running. The transport was stopped, but no automatic continuation was started because that could overlap an uncertain side effect. Inspect the current state before continuing manually.' })
      } else {
        // This is a NEW turn, never a replay of the delivered prompt. Queue it
        // before publishing the aborted boundary so a model change made from
        // that boundary is retained when pump() starts the recovery.
        queue.unshift({
          text: CODEX_STALL_CONTINUATION_PROMPT,
          options: { _stallRecoveryAttempt: 1 },
          promptIndex: userPromptNo++,
          forceFullReminder: true,
        })
        emitRaw({ kind: 'error', recoverable: true, message: 'Codex stopped responding after the turn began. The transport was stopped. A new continuation turn will inspect the current state; the original prompt was not replayed.' })
      }
      emitTurnBoundary({ kind: 'result', subtype: 'aborted', sessionId, model: activeModel, costUsd: null, usage: null, numTurns: 1, durationMs: undefined, denials: 0, resultText: null })
      stopStalledTransport({ force: true })
      return
    }

    const event = stallEvent(action, quietMs)
    if (event) emitRaw(event)
    if (action === 'status') {
      stalledSent = true
      return
    }
    if (action === 'retry') {
      // Preserve the prompt and retry budget in pump(); do not use the public
      // abort flag because that intentionally discards queued work and emits a
      // terminal aborted boundary.
      stallRetried = true
      stallRetryRequested = true
      lastEvtTs = stallNow()
      stalledSent = false
      stopStalledTransport()
      return
    }

    // The retry also went silent. Surface the durable terminal boundary now so
    // the lane cannot remain busy if the native interrupt itself is wedged.
    stallGiveupRequested = true
    stallRetryRequested = false
    queue.length = 0
    emitTurnBoundary({ kind: 'result', subtype: 'aborted', sessionId, model: activeModel, costUsd: null, usage: null, numTurns: 1, durationMs: undefined, denials: 0, resultText: null })
    stopStalledTransport({ force: true })
  }, STALL_INTERVAL_MS)
  stallTimer.unref?.()

  async function runAppServer(prompt, options = {}) {
    // Stop can win before the queued pump enters native startup. Do not launch a
    // fresh App Server merely to discover the accepted room turn was cancelled.
    if (ended || aborted || stallGiveupRequested) return true
    if (!await ensureAppServer()) return false
    // Stop can land while the cold App Server / MCP bootstrap is still awaiting.
    // The accepted turn was already closed at the room boundary; never start it
    // after bootstrap finally resolves.
    if (ended || aborted || stallGiveupRequested) return true
    mapper.setUsageBaseline(sessionId ? readCodexThreadUsage(sessionId) : null)
    turnActive = true
    try {
      // startTurn writes the prompt-bearing RPC. From this edge onward delivery
      // is at least uncertain, even if the response or first event never lands.
      stallReplaySafe = false
      activeTurnId = await appServer.startTurn({
        threadId: sessionId,
        input: prompt,
        images: Array.isArray(options.images) ? options.images : [],
        model: activeModel,
        serviceTier: codexRuntimeServiceTier(activeServiceTier),
        effort: codexNativeReasoningEffort(activeEffort),
        approvalPolicy: modeConfig.approvalPolicy,
        collaborationMode: codexDefaultCollaborationMode(activeModel, activeEffort),
      })
      touchActivity()
      // Stop may land after the RPC was written but before startTurn returns its
      // id. abort() already closed the room boundary; interrupt the now-known
      // native turn before waiting, and never let it continue invisibly.
      if (aborted || ended) {
        closeAppServerTurn(activeTurnId)
        try { await appServer.interrupt({ threadId: sessionId, turnId: activeTurnId }) } catch { /* boundary is already closed */ }
        return true
      }
      const completed = await appServer.waitForTurn(activeTurnId)
      closeAppServerTurn(completed?.turn?.id || activeTurnId)
      const status = completed?.turn?.status
      if (aborted) {
        emitTurnBoundary({ kind: 'result', subtype: 'aborted', sessionId, model: activeModel, costUsd: null, usage: null, numTurns: 1, durationMs: completed?.turn?.durationMs, denials: 0, resultText: null })
      } else if (status === 'interrupted' && (stallRetryRequested || stallGiveupRequested)) {
        // The watchdog owns this lifecycle: retry is re-armed by pump(), while
        // giveup already emitted the one terminal boundary synchronously.
      } else if (status === 'interrupted') {
        emitTurnBoundary({ kind: 'result', subtype: 'aborted', sessionId, model: activeModel, costUsd: null, usage: null, numTurns: 1, durationMs: completed?.turn?.durationMs, denials: 0, resultText: null })
      } else if (status === 'failed') {
        stallRetryRequested = false
        pushMappedEvent({ type: 'turn.failed', message: completed?.turn?.error?.message || 'codex turn failed' })
      } else {
        stallRetryRequested = false
        pushMappedEvent({ type: 'turn.completed' })
      }
    } catch (error) {
      // Once a started turn's transport fails we must not replay that prompt via
      // exec (the model may already have acted). Disable App Server for later
      // turns only; they can safely resume this thread through the stable driver.
      appServerDisabled = true
      appServerThreadReady = false
      closeAppServerTurn(activeTurnId)
      try { appServer?.end() } catch { /* noop */ }
      appServer = null
      if (!ended && !stallRetryRequested && !stallGiveupRequested) pushMappedEvent({ type: 'turn.failed', message: `codex app-server turn failed: ${error?.message || error}` })
    } finally {
      // A transport failure or interrupt can land after prose deltas but before
      // item/completed. Preserve that partial prose as one durable row rather
      // than leaving a replay-less streaming shell behind.
      flushStreamedAgentItems()
      activeTurnId = null
      turnActive = false
      inFlightTools.clear()
      appServerItems.clear()
      streamedAgentItems.clear()
    }
    return true
  }

  async function runAppServerReview(commandText) {
    if (ended || aborted || stallGiveupRequested) return true
    if (!await ensureAppServer()) return false
    if (ended || aborted || stallGiveupRequested) return true
    mapper.setUsageBaseline(sessionId ? readCodexThreadUsage(sessionId) : null)
    turnActive = true
    try {
      stallReplaySafe = false
      const started = await appServer.startReview({ threadId: sessionId, target: codexReviewTarget(commandText) })
      activeTurnId = started?.turn?.id || started?.turnId
      if (!activeTurnId) throw new Error('Codex review/start returned no turn id')
      touchActivity()
      if (aborted || ended) {
        closeAppServerTurn(activeTurnId)
        try { await appServer.interrupt({ threadId: sessionId, turnId: activeTurnId }) } catch { /* boundary is already closed */ }
        return true
      }
      const completed = await appServer.waitForTurn(activeTurnId)
      closeAppServerTurn(completed?.turn?.id || activeTurnId)
      const status = completed?.turn?.status
      if (aborted) {
        emitTurnBoundary({ kind: 'result', subtype: 'aborted', sessionId, model: activeModel, costUsd: null, usage: null, numTurns: 1, durationMs: completed?.turn?.durationMs, denials: 0, resultText: null })
      } else if (status === 'interrupted' && (stallRetryRequested || stallGiveupRequested)) {
        // Watchdog-owned interruption; pump decides retry vs terminal giveup.
      } else if (status === 'interrupted') {
        emitTurnBoundary({ kind: 'result', subtype: 'aborted', sessionId, model: activeModel, costUsd: null, usage: null, numTurns: 1, durationMs: completed?.turn?.durationMs, denials: 0, resultText: null })
      } else if (status === 'failed') {
        stallRetryRequested = false
        pushMappedEvent({ type: 'turn.failed', message: completed?.turn?.error?.message || 'codex review failed' })
      } else {
        stallRetryRequested = false
        pushMappedEvent({ type: 'turn.completed' })
      }
    } catch (error) {
      appServerDisabled = true
      appServerThreadReady = false
      closeAppServerTurn(activeTurnId)
      try { appServer?.end() } catch { /* noop */ }
      appServer = null
      if (!ended && !stallRetryRequested && !stallGiveupRequested) pushMappedEvent({ type: 'turn.failed', message: `codex review failed: ${error?.message || error}` })
    } finally {
      flushStreamedAgentItems()
      activeTurnId = null
      turnActive = false
      inFlightTools.clear()
      appServerItems.clear()
      streamedAgentItems.clear()
    }
    return true
  }

  async function runExec(prompt, options = {}) {
    if (ended || aborted || stallGiveupRequested) return
    // First turn: fresh exec. Later turns: resume THIS lane's captured thread.
    // `--last` is process-global and can cross-wire two concurrently-active Codex
    // lanes, so it is never safe in a multi-lane bridge.
    let peer
    try { peer = await ensureMcpHttp() }
    catch (e) { note(`thinkpool peer tools unavailable: ${e?.message || e}`) }
    // Detach any App Server-owned MCP session before exec initializes its own.
    // Cleanup of the old transport is deliberately asynchronous so a wedged
    // close cannot consume Codex's 30-second required-MCP handshake window.
    try { await peer?.handoff?.() }
    catch (e) { note(`thinkpool peer handoff failed: ${e?.message || e}`) }
    const args = buildCodexExecArgs({
      sessionId: turnNo === 0 ? null : sessionId,
      model: activeModel,
      serviceTier: activeServiceTier,
      effort: activeEffort,
      sandbox,
      approvalPolicy: modeConfig.approvalPolicy,
      providerConfig,
      mcpUrl: peer?.url,
      writableDirs: codexExtraWritableDirsForMode(activeMode, sandbox, publishAccess.writableDirs),
      images: Array.isArray(options.images) ? options.images : [],
      prompt,
    })

    // Snapshot lifetime totals before the turn. The mapper subtracts this from
    // the post-turn totals so result/accounting events contain this turn only.
    mapper.setUsageBaseline(sessionId ? readCodexThreadUsage(sessionId) : null)

    const runAttempt = () => new Promise((resolve, reject) => {
      // stdin: /dev/null (spike gotcha — codex blocks on stdin otherwise)
      let stdinFd
      try { stdinFd = fs.openSync('/dev/null', 'r') } catch { /* will inherit; best effort */ }
      const opts = { cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] }
      if (stdinFd != null) opts.stdio = [stdinFd, 'pipe', 'pipe']

      turnActive = true
      stallReplaySafe = false
      try {
        child = spawnImpl('codex', args, opts)
      } catch (error) {
        if (stdinFd != null) { try { fs.closeSync(stdinFd) } catch { /* noop */ } }
        turnActive = false
        error.codexExecFailure = { spawnFailure: true, hostRetrySafe: true, message: `codex failed to start: ${error.message}`, sawTerminalResult: false }
        reject(error)
        return
      }
      if (stdinFd != null) { try { fs.closeSync(stdinFd) } catch { /* child owns its duplicated fd */ } }

      const attemptChild = child
      const nativeEventTypes = []
      const rl = readline.createInterface({ input: attemptChild.stdout, crlfDelay: Infinity })
      rl.on('line', (line) => {
        if (!line.trim()) return
        let ev
        try { ev = JSON.parse(line) } catch { return /* non-JSON progress line */
        }
        // Mapper output is intentionally sparse: token_count, reconnect
        // progress, repeated thread.started, and future native event kinds may
        // produce no room row. The parsed JSONL line still proves this exact
        // child transport is alive and must refresh the watchdog clock.
        touchActivity()
        nativeEventTypes.push(ev.type)
        if (ev.type === 'item.started' && ev.item?.id && codexItemMayStillAct(ev.item)) inFlightTools.add(ev.item.id)
        if (ev.type === 'item.completed' && ev.item?.id) inFlightTools.delete(ev.item.id)
        if (ev.type === 'thread.started' && ev.thread_id) sessionId = sessionId || ev.thread_id
        if (ev.type === 'turn.completed' || ev.type === 'turn.failed') {
          sawTerminalResult = true
          stallRetryRequested = false
        }
        pushMappedEvent(ev)
      })
      // stderr is codex's human progress channel; surface tail on failure only.
      let stderrTail = ''
      let sawTerminalResult = false
      let settled = false
      attemptChild.stderr.on('data', (d) => { stderrTail += d.toString(); if (stderrTail.length > 800) stderrTail = stderrTail.slice(-800) })

      const finish = (code) => {
        if (settled) return
        settled = true
        if (child === attemptChild) child = null
        turnActive = false
        inFlightTools.clear()
        const failureMessage = `codex exec exited ${code}${stderrTail ? ': ' + stderrTail.trim().slice(-300) : ''}`
        const preTurnInitFailure = code !== 0 && code != null && !sawTerminalResult && codexExecFailedBeforeTurn({
          stderr: stderrTail,
          eventTypes: nativeEventTypes,
        })
        if (!sawTerminalResult && code !== 0 && code != null) {
          const error = new Error(failureMessage)
          error.codexExecFailure = { preTurnInitFailure, hostRetrySafe: nativeEventTypes.length === 0, message: failureMessage, sawTerminalResult: false }
          reject(error)
          return
        }
        if (aborted && !sawTerminalResult) {
          emitTurnBoundary({ kind: 'result', subtype: 'aborted', sessionId, model: activeModel, costUsd: null, usage: null, numTurns: 1, durationMs: undefined, denials: 0, resultText: null })
        }
        resolve({ preTurnInitFailure: false })
      }
      attemptChild.on('error', (error) => {
        if (settled) return
        settled = true
        if (child === attemptChild) child = null
        turnActive = false
        inFlightTools.clear()
        error.codexExecFailure = { spawnFailure: true, hostRetrySafe: nativeEventTypes.length === 0, message: `codex failed to start: ${error.message}`, sawTerminalResult: false }
        reject(error)
      })
      attemptChild.on('close', finish)
    })

    try {
      return await retryCodexSpawnAfterHostHeal(runAttempt, {
        ...codexHost,
        log: note,
        shouldHeal: (error) => error?.codexExecFailure?.hostRetrySafe === true
          && error?.codexExecFailure?.preTurnInitFailure !== true,
      })
    } catch (error) {
      child = null
      turnActive = false
      inFlightTools.clear()
      const failure = error?.codexExecFailure || error?.cause?.codexExecFailure || {}
      if (error?.code === 'TP_CODEX_HOST_MISSING') {
        emitTurnBoundary({ kind: 'error', message: error.message, recoverable: true })
      } else if (failure.preTurnInitFailure && !aborted && !stallGiveupRequested) {
        return { preTurnInitFailure: true, message: failure.message }
      } else if ((stallRetryRequested || stallGiveupRequested) && !aborted) {
        // Watchdog interruption: pump either replays once or has already
        // published the terminal giveup boundary.
      } else if (aborted) {
        emitTurnBoundary({ kind: 'result', subtype: 'aborted', sessionId, model: activeModel, costUsd: null, usage: null, numTurns: 1, durationMs: undefined, denials: 0, resultText: null })
      } else {
        emitTurnBoundary({ kind: 'error', message: failure.message || error?.message || 'codex failed to start', recoverable: true })
      }
      return { preTurnInitFailure: false }
    }
  }

  function pump() {
    if (ended) return
    const next = queue.shift()
    if (!next) return
    chain = chain.then(async () => {
      activeCommandReceipt = { cids: new Set(next.options?.commandCid ? [next.options.commandCid] : []), completed: false }
      unstartedCommandCids.delete(next.options?.commandCid)
      const stallRecoveryAttempt = Math.max(0, Number(next.options?._stallRecoveryAttempt) || 0)
      armTurnLiveness({ recoveryAttempt: stallRecoveryAttempt })
      if (stallRecoveryAttempt > 0) {
        // Claim the bridge-level busy edge immediately. Without a provider event
        // here, the prior aborted boundary can leave the queued continuation
        // painted idle during cold exec/App Server bootstrap.
        emitRaw({ kind: 'active-status', sinceMs: 0, message: 'recovering the stalled turn from current state' })
      }
      // runExec sees turnNo===0 on the FIRST turn (fresh exec); increment only
      // after, so subsequent turns resume this lane's captured thread id.
      // Claude receives these through the Agent SDK's system-reminder path.
      // Codex is one-shot per turn, so give it the same lane identity and live
      // room awareness in a compact envelope before the person's text.
      const turnCause = next.options?.turnCause || null
      const fullReminder = usesFullThinkPoolReminder({ promptIndex: next.promptIndex, forceFull: next.forceFullReminder, turnCause })
      const prompt = buildCodexPrompt({
        text: next.text,
        terminalRolePrompt,
        rolePrompt,
        roomContext: () => selectRoomContext({ force: fullReminder }),
        firstTurn: turnNo === 0,
        promptIndex: next.promptIndex,
        forceFullReminder: next.forceFullReminder,
        turnCause,
      })
      const review = /^\s*\/review(?:\s|$)/i.test(String(next.text || ''))
      let retryAttempt = false
      let execInitRetryUsed = false
      while (!ended && !aborted && !stallGiveupRequested) {
        const usedAppServer = review
          ? await runAppServerReview(next.text)
          : await runAppServer(prompt, next.options)
        if (!usedAppServer) {
          if (review) {
            stallRetryRequested = false
            emitTurnBoundary({ kind: 'error', message: 'Codex review is unavailable without the tested App Server runtime.', recoverable: true })
          } else {
            // A watchdog interruption during cold App Server startup has no
            // native turn to wait on. Treat the exec fallback itself as the one
            // retry rather than accidentally granting a third attempt.
            if (stallRetryRequested) {
              stallRetryRequested = false
              retryAttempt = true
              armTurnLiveness({ retry: true, recoveryAttempt: stallRecoveryAttempt })
              emitRaw({ kind: 'note', text: 'The turn stalled. Trying again on a new connection.' })
            }
            const outcome = await runExec(prompt, next.options)
            if (outcome?.preTurnInitFailure) {
              if (!execInitRetryUsed && !ended && !aborted && !stallGiveupRequested) {
                execInitRetryUsed = true
                armTurnLiveness({ retry: true, recoveryAttempt: stallRecoveryAttempt })
                emitRaw({ kind: 'note', text: 'Codex couldn’t start. Trying once more on a new connection.' })
                continue
              }
              emitTurnBoundary({ kind: 'error', message: outcome.message, recoverable: true })
            }
          }
        }
        if (stallRetryRequested && !retryAttempt && !stallGiveupRequested && !ended && !aborted) {
          stallRetryRequested = false
          retryAttempt = true
          armTurnLiveness({ retry: true, recoveryAttempt: stallRecoveryAttempt })
          emitRaw({ kind: 'note', text: 'The turn stalled. Trying again on a new connection.' })
          continue
        }
        break
      }
      turnNo++
      pump()
    })
  }

  return {
    get sessionId() { return sessionId },
    // Native terminal naming: a throwaway title thread must use this lane's
    // account, provider and model, but never its MCP tools or repository cwd.
    titleContext() {
      return {
        env: childEnv,
        args: buildCodexAppServerArgs({ providerConfig }),
        laneModel: activeModel,
        appServerFactory,
      }
    },
    // Best effort: names the real thread so Codex's own thread list matches the
    // room. Requires a live App Server thread; exec-fallback lanes skip it.
    async setThreadName(name) {
      const clean = String(name || '').trim()
      if (!clean || !sessionId || !appServer || appServer.alive === false || !appServerThreadReady) return false
      try {
        await appServer.request('thread/name/set', { threadId: sessionId, name: clean }, 5000)
        return true
      } catch {
        return false
      }
    },
    get usageSnapshot() { return latestUsageSnapshot },
    get turnActive() { return turnActive || compactActive },
    // A room tool that waits for a person (opening the first worker) is not a stall.
    async holdForPerson(promise) {
      awaitingUser++
      try { return await promise } finally { awaitingUser = Math.max(0, awaitingUser - 1); touchActivity() }
    },
    get canSteer() { return !!(appServer && appServer.alive !== false && appServerThreadReady && !appServerDisabled) },
    get started() { return turnActive || compactActive || !!child || !!(appServer && appServer.alive !== false) },
    sendTurn(text, options = {}) {
      if (ended) return false
      // App Server stays resident between turns. Only gate when an idle turn
      // would have to create a new host process (fresh/resumed cold lane or
      // exec fallback after App Server failure). Steering an existing process
      // and reading a restored transcript remain available under pressure.
      if (!turnActive && queue.length === 0 && !appServerThreadReady && !child) {
        const gate = typeof admitStart === 'function' ? admitStart() : { ok: true }
        if (gate?.ok === false) {
          relayEvent({ kind: 'error', message: gate.reason || 'Host memory is critically low. This Codex runtime was not started.', recoverable: true })
          return false
        }
      }
      const promptIndex = userPromptNo++
      const thisTurnForceFull = forceFullReminder
      forceFullReminder = isCodexCompactCommand(text) || /^\s*\/(?:reset|clear)\b/i.test(String(text || ''))
      if (!turnActive && turnNo === 0 && prepareCwd) {
        try { cwd = prepareCwd() || cwd } catch { /* keep original cwd */ }
      }
      if (turnActive && appServer && activeTurnId) {
        // A delivered human steer is new work for the active model call; give it
        // a fresh quiet window before declaring the transport stalled.
        touchActivity()
        const turnCause = options?.turnCause || null
        const fullReminder = usesFullThinkPoolReminder({ promptIndex, forceFull: thisTurnForceFull, turnCause })
        const prompt = buildCodexPrompt({
          text,
          terminalRolePrompt,
          rolePrompt,
          roomContext: () => selectRoomContext({ force: fullReminder }),
          promptIndex,
          forceFullReminder: thisTurnForceFull,
          turnCause,
        })
        const targetTurnId = activeTurnId
        const receipt = activeCommandReceipt
        // Serialize authored follow-ups: parallel RPCs can complete out of order.
        steerChain = steerChain.then(() => appServer.steer({ threadId: sessionId, turnId: targetTurnId, input: prompt, images: Array.isArray(options.images) ? options.images : [] }))
          .then((result) => {
            if (result?.turnId !== targetTurnId) throw new Error('Codex steer did not acknowledge the expected turn')
            if (options.commandCid && receipt) {
              receipt.cids.add(options.commandCid)
              // A completion notification can overtake the steer RPC response.
              // Settle only this acknowledged request against its captured turn,
              // never whatever turn happens to be active when the response lands.
              if (receipt.completed) {
                try { onCommandComplete?.(options.commandCid) } catch { /* consumer owns durable-write failure */ }
              }
            }
          })
          .catch((error) => {
            // Retry only after an explicit server rejection or a synchronous
            // pre-write failure. Timeout/close after write is delivery-uncertain;
            // replaying it as a new turn can execute the same instruction twice.
            if (error?.delivery === 'rejected' || error?.delivery === 'not_sent') {
              if (aborted || ended) return
              if (options.commandCid) unstartedCommandCids.add(options.commandCid)
              queue.push({ text, options, promptIndex, forceFullReminder: thisTurnForceFull })
              if (!turnActive && queue.length === 1) pump()
            } else {
              relayEvent({ kind: 'error', message: 'Codex steering delivery is uncertain; the message was not replayed automatically.', recoverable: true })
            }
          })
        return true
      }
      if (options.commandCid) unstartedCommandCids.add(options.commandCid)
      queue.push({ text, options, promptIndex, forceFullReminder: thisTurnForceFull })
      // Match Claude and Hermes: accepting an idle turn claims the lane before
      // any cold App Server, MCP, or exec bootstrap. bridge.mjs announces
      // synchronously after sendTurn(), so this is the edge that makes Thinking,
      // Stop, and the tab spinner appear at dispatch time rather than at the
      // first provider event many seconds later.
      // Native compaction already owns that public busy edge. A human turn
      // accepted during it stays queued without flipping the ordinary-turn
      // latch; otherwise compactContext's post-bootstrap recheck mistakes the
      // queued turn for an active one and abandons a compaction it already owns.
      if (!turnActive && !compactActive) {
        aborted = false
        armTurnLiveness({ recoveryAttempt: 0 })
      }
      // start the pump if idle
      if (queue.length === 1 && !compactActive) pump()
      return true
    },
    // Retire the resident App Server after a completed spawned-worker turn while
    // retaining sessionId/turnNo. A later turn creates a fresh process and
    // resumes the exact Codex thread.
    async park() {
      if (ended || turnActive || compactActive || queue.length) return false
      const settling = chain
      try { await settling } catch { /* a failed turn is still fully disposed */ }
      try { await steerChain } catch { /* steering failure is already surfaced */ }
      if (ended || turnActive || compactActive || queue.length || child || activeTurnId) return false
      const server = appServer
      if (server) {
        retiredAppServers.add(server)
        appServer = null
        appServerThreadReady = false
        appServerItems.clear()
        streamedAgentItems.clear()
        try { server.end() } catch { return false }
      }
      return true
    },
    abort() {
      const activeChain = chain
      const bootstrapOnly = turnActive && !activeTurnId && !child
      aborted = true
      stallRetryRequested = false
      stallGiveupRequested = false
      queue.length = 0
      closeAppServerTurn(activeTurnId)
      let interrupt = Promise.resolve()
      if (appServer && activeTurnId) interrupt = appServer.interrupt({ threadId: sessionId, turnId: activeTurnId }).catch(() => {})
      if (child) { try { child.kill('SIGTERM') } catch { /* noop */ } ; setTimeout(() => { try { child?.kill('SIGKILL') } catch { /* noop */ } }, 1500) }
      else if (bootstrapOnly) {
        // No native turn exists to produce a boundary. Close the optimistic
        // accepted turn exactly once and let runAppServer's post-bootstrap
        // aborted check discard the delayed startup.
        emitTurnBoundary({ kind: 'result', subtype: 'aborted', sessionId, model: activeModel, costUsd: null, usage: null, numTurns: 0, durationMs: undefined, denials: 0, resultText: null })
      }
      // `code-turn` may already be queued behind Stop in Realtime. Resolve only
      // after the interrupted native turn's chain has fully unwound; accepting a
      // new turn earlier lets the old finally/result close the new lifecycle.
      return interrupt.then(() => activeChain).catch(() => activeChain).then(() => {})
    },
    end() {
      ended = true
      turnActive = false
      if (stallTimer) stallClearInterval(stallTimer)
      relayEvent.cancel()
      queue.length = 0
      closeAppServerTurn(activeTurnId)
      if (child) { try { child.kill() } catch { /* noop */ } }
      try { appServer?.end() } catch { /* noop */ }
      void mcpHttpPromise?.then((h) => h.close()).catch(() => {})
    },
    setModel(nextModel) {
      if (!nextModel || turnActive) return false
      const requestedModel = String(nextModel)
      if (!accountModelIds.has(requestedModel)) return false
      activeModel = requestedModel
      mapper.setModel(activeModel)
      const nextEffort = normalizeCodexReasoningEffort(activeEffort, { models, model: activeModel })
      if (nextEffort !== activeEffort) {
        activeEffort = nextEffort
        relayEvent({ kind: 'effort', level: activeEffort })
      }
      if (activeServiceTier === 'fast' && !codexModelSupportsFastMode({ models, model: activeModel })) activeServiceTier = 'default'
      return true
    },
    setServiceTier(nextTier) {
      if (turnActive || compactActive || queue.length) return false
      const normalized = normalizeCodexServiceTier(nextTier)
      if (!normalized) return false
      if (normalized === 'fast' && !codexModelSupportsFastMode({ models, model: activeModel })) return false
      if (normalized === activeServiceTier) return true
      activeServiceTier = normalized
      // Fast mode is a process-level feature flag as well as a per-turn tier.
      // Retire the idle App Server so the next turn starts with matching config.
      const server = appServer
      if (server) {
        retiredAppServers.add(server)
        appServer = null
        appServerThreadReady = false
        appServerItems.clear()
        streamedAgentItems.clear()
        try { server.end() } catch { /* next turn can fall back to exec */ }
      }
      return true
    },
    setMode(nextMode) {
      if (turnActive || !CODEX_MODE_CONFIG[nextMode]) return false
      activeMode = nextMode
      modeConfig = codexConfigForMode(activeMode)
      sandbox = modeConfig.sandbox
      // A mode change deliberately starts a fresh native thread so no prior
      // rollout can carry stale permission state; thinkpool keeps the lane log.
      sessionId = null
      turnNo = 0
      latestUsageSnapshot = null
      appServerThreadReady = false
      return true
    },
    setEffort(nextEffort) {
      if (turnActive || !availableEfforts().includes(nextEffort)) return false
      activeEffort = nextEffort
      relayEvent({ kind: 'effort', level: activeEffort })
      return true
    },
    get serviceTier() { return activeServiceTier },
    get supportsFastMode() { return codexModelSupportsFastMode({ models, model: activeModel }) },
    clearContext() {
      if (turnActive) return false
      sessionId = null
      turnNo = 0
      latestUsageSnapshot = null
      appServerThreadReady = false
      return true
    },
    async compactContext() {
      if (turnActive || compactActive) return false
      // A Stop latch belongs to the turn it cancelled. sendTurn clears it when
      // accepting new work, but /compact enters through this direct control path.
      // Leaving it set makes appServerNotification discard the real
      // turn/started event, then the five-second waiter falsely declares failure
      // while Codex continues compacting the old thread in the background.
      aborted = false
      compactActive = true
      let startTimer = null
      let compactAccepted = false
      try {
        const readyAppServer = await ensureAppServer()
        // compactActive claims the lane before bootstrap, so sendTurn queues
        // behind us. An independently active ordinary turn still wins safely.
        if (!readyAppServer || turnActive) return false
        const compactTurn = new Promise((resolve, reject) => {
          startTimer = setTimeout(() => {
            compactStartWaiter = null
            reject(new Error('Codex did not start the compaction turn'))
          }, 5000)
          compactStartWaiter = { resolve, reject }
        })
        await appServer.compact({ threadId: sessionId })
        compactAccepted = true
        const turnId = await compactTurn
        if (startTimer) clearTimeout(startTimer)
        const completed = await appServer.waitForTurn(turnId)
        closeAppServerTurn(completed?.turn?.id || turnId)
        const status = completed?.turn?.status
        if (status === 'completed') return true
        throw new Error(completed?.turn?.error?.message || `compaction ${status || 'failed'}`)
      } catch (error) {
        // Once thread/compact/start was accepted, replaying via a bounded-recap
        // reset is unsafe: the native compaction may still complete (the exact
        // production failure this guard closes). Preserve the existing thread
        // and report uncertainty instead of executing a second compaction path.
        if (compactAccepted || !['rejected', 'not_sent'].includes(error?.delivery)) {
          note(`Native Codex compaction status is uncertain; existing context was preserved: ${error?.message || error}`)
          return null
        }
        note(`Native Codex compaction unavailable; using bounded recap fallback: ${error?.message || error}`)
        return false
      } finally {
        if (startTimer) clearTimeout(startTimer)
        compactStartWaiter = null
        compactActive = false
        // A human turn accepted while compaction owned the App Server is queued,
        // not started concurrently. Hand it to the ordinary serialized pump now.
        if (queue.length) pump()
      }
    },
    async accountUsage() {
      if (!await ensureAppServer()) return null
      const [usage, limits] = await Promise.all([
        appServer.accountUsage().catch(() => null),
        appServer.accountRateLimits().catch(() => null),
      ])
      return { usage, limits }
    },
  }
}
