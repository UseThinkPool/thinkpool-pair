// Google Antigravity (`agy`) structured runtime over ACP stdio (`agy acp`).
// Implements the same narrow session contract as hermes-session/opencode-session.
//
// Observed on agy 1.5.32 (2026-12-16 spike, Gemini API key, Hydrogen):
//   initialize → authMethods [oauth-personal, gemini-api-key, agent-platform],
//   sessionCapabilities {resume, close, load, list, fork}, mcpCapabilities.http,
//   promptCapabilities.image; session/new → models + modes (default, accept-edits,
//   plan); session/set_model; session/request_permission with a diff before a
//   write; session/cancel stops a long turn in ~3s; session/resume restores a
//   conversation in a fresh process.
//
// Authority: agy always runs in its own `default` mode, so every edit and command
// it wants to run comes back as session/request_permission. The bridge decides
// with the same mode policy as Claude/Hermes (autoAllow, catastrophic guard, room
// permission cards). Plan additionally switches agy to its native `plan` mode and
// the bridge refuses every permission request.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { AcpClient } from './acp-client.mjs'
import { HermesEventMapper, hermesToolFor } from './hermes-event-mapper.mjs'
import { buildHermesPromptText } from './hermes-session.mjs'
import { startCodexMcpHttp } from './codex-mcp-http.mjs'
import { autoAllow, classifyRisk } from './claude-session.mjs'
import { crossPostNeedsCard } from './cross-terminal.mjs'
import { createRoomContextSelector, usesFullThinkPoolReminder } from './thinkpool-room-prompt.mjs'
import { createCumulativeEventRelay } from './cumulative-event-relay.mjs'
import { inspectCatastrophicTool } from './catastrophic-command-guard.mjs'
import { HERMES_PLAN_SAFE_MCP_TOOLS, HERMES_QUESTION_MCP_TOOL } from './hermes-policy.mjs'
import { ROOM_FILE_DELIVERY_TOOL } from './room-file-delivery.mjs'
import { probeAntigravityLogin, probeAntigravityRuntime } from './antigravity-probe.mjs'
import {
  ANTIGRAVITY_SIGN_IN_REQUIRED, antigravityAuthMethod, antigravityChildEnv,
  isAuthRequiredError, readAntigravityApiKey,
} from './antigravity-auth.mjs'

export const ANTIGRAVITY_COMMAND = 'agy'
export const ANTIGRAVITY_ARGS = Object.freeze(['acp', '--disable-telemetry'])
export const ANTIGRAVITY_ACP_PROTOCOL_VERSION = 1
export const ANTIGRAVITY_SUPPORTED_MODES = new Set(['default', 'acceptEdits', 'plan', 'bypassPermissions'])
const INITIALIZE_TIMEOUT_MS = 20_000
const SESSION_TIMEOUT_MS = 45_000

const imageBlock = (imagePath) => {
  const ext = path.extname(imagePath).toLowerCase()
  const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg'
  return { type: 'image', mimeType, data: fs.readFileSync(imagePath).toString('base64') }
}

export const antigravityModelList = (state) => (state?.availableModels || [])
  .map((item) => ({ value: item.modelId, displayName: item.name || item.modelId, description: item.description || '' }))
  .filter((item) => item.value)

// thinkpool modes → agy's native mode. Approval semantics live in the bridge, so
// only Plan changes agy's own mode.
export const antigravityAcpMode = (mode) => mode === 'plan' ? 'plan' : 'default'

export function antigravityPermissionOutcome(decision, options = []) {
  if (decision === 'deny' || !decision) return { outcome: 'cancelled' }
  const preferred = decision === 'always'
    ? ['allow_always', 'allow_once']
    : ['allow_once', 'allow_always']
  const option = preferred.map((kind) => options.find((item) => item?.kind === kind)).find(Boolean)
    || options.find((item) => String(item?.kind || '').startsWith('allow'))
  return option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' }
}

// agy names MCP tools by server and tool. Accept the separators seen across ACP
// agents, and only for thinkpool's own distinctive tool names.
const PEER_TOOLS = [...HERMES_PLAN_SAFE_MCP_TOOLS, 'post_to_terminal', 'post_to_session', HERMES_QUESTION_MCP_TOOL, ROOM_FILE_DELIVERY_TOOL]
export function antigravityPeerTool(name) {
  const lower = String(name || '').toLowerCase().trim()
  return PEER_TOOLS.find((tool) => [
    tool, `mcp__thinkpool__${tool}`, `mcp_thinkpool_${tool}`, `thinkpool/${tool}`, `thinkpool:${tool}`, `thinkpool.${tool}`, `thinkpool__${tool}`,
  ].includes(lower)) || null
}

// agy names its tool inputs in PascalCase and routes every MCP call through one
// generic tool: rawInput { ServerName, ToolName, Arguments } (observed 2026-12-16,
// title "MCP Tool read_terminal", kind execute). Map that to the canonical
// `mcp__<server>__<tool>` name with the real arguments, so room tools get the
// room-tool policy instead of being treated as a shell command. Shell commands
// arrive with CommandLine; expose it as `command` so the catastrophic guard and
// autoAllow see the real command line.
export function antigravityToolFor(update = {}) {
  const raw = update.rawInput && typeof update.rawInput === 'object' ? update.rawInput : {}
  if (typeof raw.ServerName === 'string' && typeof raw.ToolName === 'string' && raw.ServerName && raw.ToolName) {
    const args = raw.Arguments && typeof raw.Arguments === 'object' && !Array.isArray(raw.Arguments) ? raw.Arguments : {}
    return { name: `mcp__${raw.ServerName}__${raw.ToolName}`, input: args }
  }
  const tool = hermesToolFor(update)
  const commandLine = typeof raw.CommandLine === 'string' ? raw.CommandLine : typeof raw.Command === 'string' ? raw.Command : null
  if (tool.name === 'Bash' && commandLine) return { name: 'Bash', input: { ...tool.input, command: commandLine } }
  const filePath = raw.AbsolutePath || raw.TargetFile || raw.FilePath || raw.Path
  if ((tool.name === 'Read' || tool.name === 'Write' || tool.name === 'Edit' || tool.name === 'MultiEdit') && typeof filePath === 'string' && !tool.input?.file_path) {
    return { ...tool, input: { ...tool.input, file_path: filePath, path: filePath } }
  }
  return tool
}

// Token usage: ACP `usage` when present, else agy's `_meta.antigravity.turnUsage`.
export function antigravityTurnUsage(result) {
  const raw = result?.usage || result?._meta?.antigravity?.turnUsage || null
  if (!raw || typeof raw !== 'object') return null
  const num = (...keys) => { for (const key of keys) { const n = Number(raw[key]); if (Number.isFinite(n) && n >= 0) return n } return 0 }
  return {
    inputTokens: num('inputTokens', 'input_tokens', 'promptTokens', 'promptTokenCount'),
    cachedReadTokens: num('cachedReadTokens', 'cachedTokens', 'cachedContentTokenCount'),
    outputTokens: num('outputTokens', 'output_tokens', 'candidatesTokens', 'candidatesTokenCount'),
    thoughtTokens: num('thoughtTokens', 'thoughtsTokens', 'thoughtsTokenCount'),
  }
}

const createAcpClient = (options) => new AcpClient(options)
export const AGY_EXECUTOR_ERROR = /(?:^|\n)\s*⚠\s*agent executor error\b/

export function startAntigravitySession({
  cwd, model, resume, env = process.env, mode = 'default', onEvent, requestPermission,
  roomContext, terminalRolePrompt, rolePrompt, mcpServers, prepareCwd = null,
  command = ANTIGRAVITY_COMMAND, args = ANTIGRAVITY_ARGS, clientFactory = createAcpClient,
  mcpHttpFactory = startCodexMcpHttp, lazy = false, readApiKey = readAntigravityApiKey,
  probe = probeAntigravityRuntime, loginStatus = probeAntigravityLogin,
  crossPostGate = null, didSpawnTarget = null, crossRoomPostGate = null,
  admitStart = null, onNativeTitle = null, flowRole = null, sliceType = null, spawned = false,
} = {}) {
  if (flowRole || sliceType === 'review' || sliceType === 'plan') {
    throw new Error('Antigravity runtime selection rejected: structural_role_unsupported')
  }
  let activeCwd = cwd
  const requestedModel = model || null
  let activeModel = requestedModel
  let activeMode = ANTIGRAVITY_SUPPORTED_MODES.has(mode) ? mode : 'default'
  let sessionId = resume || null
  let client = null
  let mapper = null
  let mcpHttp = null
  let starting = null
  let ended = false
  let turnActive = false
  let started = false
  let crashed = false
  let firstTurn = true
  let userPromptNo = 0
  let forceFullReminder = true
  let stderrTail = ''
  let promptChain = Promise.resolve()
  let activeTurnId = 0
  let modelSwitchPending = false
  let bootCancelled = false
  // agy's native mode is only plan vs default; approval policy is owned by the
  // bridge from activeMode. Every session/prompt waits until agy's native mode
  // matches antigravityAcpMode(activeMode), draining set_mode calls still in
  // flight from an earlier switch or from boot.
  let appliedAcpMode = null
  let availableAcpModes = new Set()
  let acpModeQueue = Promise.resolve()
  let retireClient = () => {}
  const abortedTurns = new Set()
  const selectRoomContext = createRoomContextSelector(roomContext)
  const emit = createCumulativeEventRelay((event) => { try { onEvent?.(event) } catch { /* consumer isolation */ } })

  async function onRequest(method, params, requestId) {
    if (method !== 'session/request_permission') throw Object.assign(new Error(`Unsupported ACP client method: ${method}`), { code: -32601 })
    const tool = antigravityToolFor(params?.toolCall || mapper?.tools.get(params?.toolCall?.toolCallId) || {})
    const peerTool = antigravityPeerTool(tool.name) || antigravityPeerTool(params?.toolCall?.title)
    const toolName = peerTool ? `mcp__thinkpool__${peerTool}` : String(tool.name || 'Antigravity tool')
    const options = params?.options || []
    const card = {
      id: `antigravity-perm:${requestId}`,
      toolName,
      input: tool.input,
      risk: peerTool?.startsWith('post_to_') ? 'high' : classifyRisk(toolName, tool.input),
    }
    const catastrophe = inspectCatastrophicTool({ toolName: card.toolName, input: card.input, cwd: activeCwd })
    if (catastrophe.blocked) return { outcome: { outcome: 'cancelled' } }
    // Room reads, questions and file delivery create their own room surfaces.
    if (HERMES_PLAN_SAFE_MCP_TOOLS.includes(peerTool) || peerTool === HERMES_QUESTION_MCP_TOOL || peerTool === ROOM_FILE_DELIVERY_TOOL) {
      return { outcome: antigravityPermissionOutcome('allow', options) }
    }
    if (peerTool === 'post_to_terminal') {
      const gate = crossPostGate ? crossPostGate(tool.input?.terminal) : { ok: true }
      if (!gate.ok) return { outcome: { outcome: 'cancelled' } }
      // A spawned lane never cross-posts (spawned-lane-policy.mjs). Gate BEFORE
      // the bypass-mode auto-allow below, which would otherwise let it through.
      if (spawned) return { outcome: { outcome: 'cancelled' } }
      const spawnedByMe = didSpawnTarget ? !!didSpawnTarget(tool.input?.terminal) : false
      if (!crossPostNeedsCard({ mode: activeMode, spawnedByMe })) return { outcome: antigravityPermissionOutcome('allow', options) }
    }
    if (peerTool === 'post_to_session') {
      const gate = crossRoomPostGate ? crossRoomPostGate() : { ok: true }
      if (!gate.ok) return { outcome: { outcome: 'cancelled' } }
      // A spawned lane never cross-posts (spawned-lane-policy.mjs).
      if (spawned) return { outcome: { outcome: 'cancelled' } }
      let decision = 'deny'
      try { decision = await requestPermission?.(card) } catch { /* fail closed */ }
      return { outcome: antigravityPermissionOutcome(decision, options) }
    }
    if (activeMode === 'plan') return { outcome: { outcome: 'cancelled' } }
    if (autoAllow({ toolName: card.toolName, input: card.input, mode: activeMode, cwd: activeCwd })) {
      return { outcome: antigravityPermissionOutcome('allow', options) }
    }
    let decision = 'deny'
    try { decision = await requestPermission?.(card) } catch { /* fail closed */ }
    return { outcome: antigravityPermissionOutcome(decision, options) }
  }

  function onNotification(method, params) {
    if (method !== 'session/update') return
    mapper?.push(params)
  }

  async function boot() {
    if (ended) throw new Error('Antigravity session is closed')
    if (crashed) throw new Error('Antigravity ACP process crashed; this lane must be restarted before sending another turn')
    if (starting) return starting
    if (started && client?.alive && mapper) return
    const gate = typeof admitStart === 'function' ? admitStart() : { ok: true }
    if (gate?.ok === false) throw new Error(gate.reason || 'Host memory is critically low. This Antigravity runtime was not started.')
    starting = (async () => {
      if (!started && prepareCwd) {
        try { activeCwd = prepareCwd() || activeCwd } catch { /* retain original cwd */ }
      }
      if (command === ANTIGRAVITY_COMMAND && clientFactory === createAcpClient) {
        const probed = probe({ command })
        if (!probed.available) throw new Error(`Antigravity runtime unavailable: ${probed.reason || 'agy is not installed'}`)
      }
      const thinkpool = mcpServers?.thinkpool
      if (thinkpool && !mcpHttp) mcpHttp = await mcpHttpFactory({ sdkServer: thinkpool })
      // A confirmed Google login wins; the stored key is then not even passed to agy.
      const signedIn = !!loginStatus({ command })
      const apiKey = signedIn ? null : readApiKey()
      let retired = false
      retireClient = () => { retired = true }
      client = clientFactory({
        command, args: [...args], cwd: activeCwd, env: antigravityChildEnv(env, apiKey),
        onNotification,
        onRequest,
        onStderr: (text) => { stderrTail = (stderrTail + text).slice(-2000) },
        onClose: (error) => {
          if (ended || crashed || retired) return
          crashed = true
          turnActive = false
          emit({ kind: 'error', message: `Antigravity ACP closed unexpectedly: ${error?.message || error}`, recoverable: true })
        },
      })
      client.start()
      const initialized = await client.request('initialize', {
        protocolVersion: ANTIGRAVITY_ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'thinkpool-pair', title: 'thinkpool Code', version: '1' },
      }, INITIALIZE_TIMEOUT_MS)
      if (initialized?.protocolVersion !== ANTIGRAVITY_ACP_PROTOCOL_VERSION) {
        throw new Error(`Unsupported Antigravity ACP protocol ${initialized?.protocolVersion ?? 'unknown'}; expected ${ANTIGRAVITY_ACP_PROTOCOL_VERSION}`)
      }
      const authMethod = antigravityAuthMethod({ authMethods: initialized?.authMethods, apiKey, signedIn })
      let tierName = null
      if (authMethod) {
        const auth = await client.request('authenticate', { methodId: authMethod }, INITIALIZE_TIMEOUT_MS)
        tierName = typeof auth?._meta?.antigravity?.tier?.name === 'string' ? auth._meta.antigravity.tier.name.slice(0, 80) : null
      }
      const params = { cwd: path.resolve(activeCwd || process.cwd()), mcpServers: mcpHttp ? [{ type: 'http', name: 'thinkpool', url: mcpHttp.url, headers: [] }] : [] }
      mapper = new HermesEventMapper({ onEvent: emit, onTitle: onNativeTitle, sessionId, model: activeModel, label: 'Antigravity', idPrefix: 'antigravity', toolFor: antigravityToolFor })
      let state
      try {
        if (sessionId) {
          if (!initialized?.agentCapabilities?.sessionCapabilities?.resume) {
            throw new Error(`Antigravity session ${sessionId} cannot be resumed by this agy release; no fresh session was substituted`)
          }
          state = await client.request('session/resume', { ...params, sessionId }, SESSION_TIMEOUT_MS)
        } else state = await client.request('session/new', params, SESSION_TIMEOUT_MS)
      } catch (error) {
        if (isAuthRequiredError(error)) throw new Error(ANTIGRAVITY_SIGN_IN_REQUIRED)
        if (sessionId) throw new Error(`Antigravity session ${sessionId} is not available; no fresh session was substituted (${error?.message || error})`)
        throw error
      }
      if (!sessionId) sessionId = state?.sessionId || null
      if (!sessionId) throw new Error('Antigravity ACP did not return a session id')
      mapper.sessionId = sessionId
      const serverModel = state?.models?.currentModelId || null
      activeModel = requestedModel || serverModel || activeModel
      if (requestedModel && requestedModel !== serverModel) {
        await client.request('session/set_model', { sessionId, modelId: activeModel }, SESSION_TIMEOUT_MS)
      }
      const acpMode = antigravityAcpMode(activeMode)
      const currentAcpMode = state?.modes?.currentModeId || null
      availableAcpModes = new Set((state?.modes?.availableModes || []).map((item) => item?.id).filter(Boolean))
      if (availableAcpModes.has(acpMode) && currentAcpMode !== acpMode) {
        await client.request('session/set_mode', { sessionId, modeId: acpMode }, SESSION_TIMEOUT_MS)
        appliedAcpMode = acpMode
      } else {
        appliedAcpMode = currentAcpMode || acpMode
      }
      const publishedModels = state?.models ? { ...state.models, currentModelId: activeModel } : { currentModelId: activeModel, availableModels: [] }
      // The bridge owns the lane's mode vocabulary; never publish agy's ids
      // (accept-edits) as the lane mode.
      mapper.startSession({ sessionId, models: publishedModels, modes: undefined, commands: [] })
      started = true
      emit({
        kind: 'capabilities', runtime: 'antigravity', protocol: 'acp', protocolVersion: initialized.protocolVersion,
        capabilities: initialized?.agentCapabilities || {}, models: antigravityModelList(state?.models),
        provider: authMethod === 'gemini-api-key' ? 'Gemini API key' : `Google account${tierName ? ` (${tierName})` : ' (agy login)'}`, flow: false,
      })
    })().catch(async (error) => {
      crashed = true
      client?.end()
      try { await mcpHttp?.close() } catch { /* startup cleanup */ }
      mcpHttp = null
      if (!bootCancelled) emit({ kind: 'error', message: `Antigravity startup failed: ${error?.message || error}${stderrTail && !isAuthRequiredError(error) ? `: ${stderrTail.trim().slice(-240)}` : ''}`, recoverable: true })
      throw error
    }).finally(() => { starting = null; bootCancelled = false })
    return starting
  }

  function reviveAfterExplicitRetry() {
    if (!crashed || ended) return
    retireClient()
    client?.end()
    client = null
    mapper = null
    crashed = false
    stderrTail = ''
  }

  function finishAbortedTurn() {
    if (mapper) mapper.finishTurn({ stopReason: 'cancelled' })
    else emit({ kind: 'result', subtype: 'aborted', sessionId, model: activeModel, costUsd: null, usage: null, numTurns: 1, durationMs: undefined, denials: 0, resultText: null })
  }

  function promptBlocks(text, options = {}, { promptIndex = 0, forceFull = false } = {}) {
    // agy's own slash commands only work as the first character of a pure-text prompt.
    if (/^\s*\//.test(String(text))) return [{ type: 'text', text: String(text) }]
    const turnCause = options?.turnCause || null
    const fullReminder = usesFullThinkPoolReminder({ promptIndex, forceFull, turnCause })
    const blocks = [{ type: 'text', text: buildHermesPromptText({
      text: String(text),
      firstTurn,
      terminalRolePrompt,
      rolePrompt,
      roomContext: () => selectRoomContext({ force: fullReminder }),
      promptIndex,
      forceFullReminder: forceFull,
      turnCause,
    }) }]
    for (const imagePath of (Array.isArray(options.images) ? options.images : [])) {
      try { blocks.push(imageBlock(imagePath)) } catch { /* quoted host path remains in text */ }
    }
    return blocks
  }

  function queueAcpModeSet(target, { silent = false } = {}) {
    const run = async () => {
      if (ended || crashed || !started || !client?.alive || !sessionId) {
        return { ok: false, error: new Error('Antigravity session is not available for a mode switch') }
      }
      if (appliedAcpMode === target) return { ok: true }
      if (availableAcpModes.size && !availableAcpModes.has(target)) {
        const error = new Error(`Antigravity native mode ${target} is unavailable`)
        if (!silent && !ended) emit({ kind: 'error', message: `Antigravity mode switch failed: ${error.message}`, recoverable: true })
        return { ok: false, error }
      }
      try {
        await client.request('session/set_mode', { sessionId, modeId: target }, SESSION_TIMEOUT_MS)
        appliedAcpMode = target
        return { ok: true }
      } catch (error) {
        if (!silent && !ended) emit({ kind: 'error', message: `Antigravity mode switch failed: ${error?.message || error}`, recoverable: true })
        return { ok: false, error }
      }
    }
    const result = acpModeQueue.then(run, run)
    acpModeQueue = result.then(() => undefined, () => undefined)
    return result
  }

  async function ensureAcpModeForPrompt(turnId) {
    for (let attempts = 0; attempts < 16; attempts += 1) {
      await acpModeQueue
      if (abortedTurns.has(turnId) || ended) return false
      if (crashed || !client?.alive || !sessionId) throw new Error('Antigravity ACP session is unavailable before the turn')
      const desired = antigravityAcpMode(activeMode)
      if (desired === appliedAcpMode) return true
      const result = await queueAcpModeSet(desired, { silent: true })
      if (!result?.ok) throw new Error(`Antigravity mode switch failed: ${result?.error?.message || result?.error || 'unknown error'}`)
      if (abortedTurns.has(turnId) || ended) return false
      if (antigravityAcpMode(activeMode) === desired) return true
    }
    throw new Error('Antigravity mode switch did not settle before the turn')
  }

  async function runPrompt(text, options, { turnId, promptIndex, forceFull }) {
    try { await boot() }
    catch (error) {
      if (abortedTurns.has(turnId)) return
      throw error
    }
    if (abortedTurns.has(turnId)) return
    try {
      if (!(await ensureAcpModeForPrompt(turnId))) return
    } catch (error) {
      if (abortedTurns.has(turnId)) return
      throw error
    }
    if (abortedTurns.has(turnId) || ended) return
    let result
    try {
      result = await client.request('session/prompt', { sessionId, prompt: promptBlocks(text, options, { promptIndex, forceFull }), messageId: randomUUID() }, 0)
    } catch (error) {
      if (abortedTurns.has(turnId)) return
      throw error
    }
    if (abortedTurns.has(turnId)) return
    turnActive = false
    firstTurn = false
    if (antigravityAcpMode(activeMode) !== appliedAcpMode) void queueAcpModeSet(antigravityAcpMode(activeMode))
    // agy reports a provider failure (quota 429, auth, network) as assistant prose
    // with stopReason end_turn. Never let the room read that turn as a success.
    const failed = AGY_EXECUTOR_ERROR.test(`${mapper.turnText || ''}\n${mapper.text || ''}`)
    mapper.finishTurn({ stopReason: failed ? 'error' : result?.stopReason, usage: antigravityTurnUsage(result) })
  }

  if (!lazy) queueMicrotask(() => { void boot().catch(() => {}) })

  return {
    get sessionId() { return sessionId },
    get turnActive() { return turnActive },
    get queuedDepth() { return 0 },
    get canSteer() { return false },
    get started() { return started },
    get models() { return [] },
    get effort() { return null },
    sendTurn(text, options = {}) {
      if (ended || turnActive) return false
      if (!client?.alive && !starting) {
        const gate = typeof admitStart === 'function' ? admitStart() : { ok: true }
        if (gate?.ok === false) {
          emit({ kind: 'error', message: gate.reason || 'Host memory is critically low. This Antigravity runtime was not started.', recoverable: true })
          return false
        }
      }
      const promptIndex = userPromptNo++
      const forceFull = forceFullReminder
      forceFullReminder = false
      // A crash never replays work by itself; a later explicit turn is the
      // authority to start a fresh process and resume the same session id.
      reviveAfterExplicitRetry()
      const turnId = ++activeTurnId
      turnActive = true
      promptChain = promptChain.then(() => runPrompt(text, options, { turnId, promptIndex, forceFull })).catch((error) => {
        turnActive = false
        emit({ kind: 'error', message: `Antigravity turn failed: ${error?.message || error}`, recoverable: true })
      })
      return true
    },
    // End only the per-lane ACP process after a completed spawned-worker turn;
    // the next turn resumes the same session id in a fresh process.
    async park() {
      if (ended || turnActive || modelSwitchPending || starting) return false
      try { await promptChain } catch { /* surfaced already */ }
      if (ended || turnActive || modelSwitchPending || starting) return false
      const oldClient = client
      retireClient()
      client = null
      mapper = null
      started = false
      crashed = false
      stderrTail = ''
      try { oldClient?.end() } catch { return false }
      return true
    },
    async abort() {
      if (!turnActive) return
      const turnId = activeTurnId
      abortedTurns.add(turnId)
      if (abortedTurns.size > 32) abortedTurns.delete(abortedTurns.values().next().value)
      turnActive = false
      firstTurn = false
      if (starting) {
        bootCancelled = true
        retireClient()
        client?.end()
        finishAbortedTurn()
        await promptChain.catch(() => {})
        return
      }
      finishAbortedTurn()
      if (!sessionId || !client?.alive) { await promptChain.catch(() => {}); return }
      await client.notify('session/cancel', { sessionId }).catch((error) => {
        // Never show a stopped lane while an un-cancelled agy may still run tools.
        crashed = true
        client?.end()
        emit({ kind: 'error', message: `Antigravity cancellation delivery failed; ACP process stopped: ${error?.message || error}`, recoverable: true })
      })
      await promptChain.catch(() => {})
      if (!turnActive && !ended) void queueAcpModeSet(antigravityAcpMode(activeMode))
    },
    end() {
      ended = true
      turnActive = false
      emit.cancel()
      if (sessionId && client?.alive) void client.request('session/close', { sessionId }, 1500).catch(() => {}).finally(() => client?.end())
      else client?.end()
      void mcpHttp?.close().catch(() => {})
    },
    setModel(nextModel) {
      if (!nextModel || turnActive || modelSwitchPending || ended) return false
      const requested = String(nextModel)
      modelSwitchPending = true
      void boot().then(() => client.request('session/set_model', { sessionId, modelId: requested }, SESSION_TIMEOUT_MS)).then(() => {
        if (ended) return
        activeModel = requested
        if (mapper) mapper.model = activeModel
        emit({ kind: 'model-switch', status: 'success', model: activeModel, requested })
      }).catch((error) => { if (!ended) emit({ kind: 'model-switch', status: 'failed', model: activeModel, requested, message: `Antigravity model switch failed: ${error?.message || error}` }) })
        .finally(() => { modelSwitchPending = false })
      return true
    },
    setMode(nextMode) {
      if (!ANTIGRAVITY_SUPPORTED_MODES.has(nextMode)) return false
      const priorAcp = antigravityAcpMode(activeMode)
      activeMode = nextMode
      emit({ kind: 'mode', mode: activeMode })
      // The approval policy in onRequest follows activeMode immediately. While
      // idle, queue agy's native plan/default change right away; mid-turn the
      // next runPrompt drains it before session/prompt.
      const nextAcp = antigravityAcpMode(activeMode)
      if (started && !turnActive && nextAcp !== priorAcp) void queueAcpModeSet(nextAcp)
      return true
    },
    setEffort() { return false },
    clearContext() { return false },
    warm() { void boot().catch(() => {}) },
  }
}
