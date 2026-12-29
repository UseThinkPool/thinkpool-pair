// Hermes Agent structured runtime over the official ACP stdio transport.
// Implements the same narrow session contract as claude-session/codex-session.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { AcpClient } from './acp-client.mjs'
import { HermesEventMapper, hermesToolFor } from './hermes-event-mapper.mjs'
import { probeHermesRuntime } from './hermes-probe.mjs'
import { refreshHermesCatastrophicGuard } from './hermes-setup.mjs'
import { HERMES_PLAN_SAFE_MCP_TOOLS, HERMES_QUESTION_MCP_TOOL, hermesExactInventory, hermesPolicyEnv, hermesRoleFor } from './hermes-policy.mjs'
import { startCodexMcpHttp } from './codex-mcp-http.mjs'
import { autoAllow, classifyRisk } from './claude-session.mjs'
import { crossPostNeedsCard } from './cross-terminal.mjs'
import { buildThinkPoolTurnGuidance, createRoomContextSelector, usesFullThinkPoolReminder } from './thinkpool-room-prompt.mjs'
import { createCumulativeEventRelay } from './cumulative-event-relay.mjs'
import { HERMES_REASONING_EFFORT_IDS } from './reasoning-effort.mjs'
import { inspectCatastrophicTool } from './catastrophic-command-guard.mjs'
import { hermesProjectSkillEnv } from './runtime-skill-parity.mjs'
import { ROOM_FILE_DELIVERY_TOOL } from './room-file-delivery.mjs'

export const HERMES_COMMAND = 'thinkpool'
export const HERMES_ACP_PROTOCOL_VERSION = 1
export const HERMES_SUPPORTED_MODES = new Set(['default', 'acceptEdits', 'plan', 'bypassPermissions'])
export const HERMES_EFFORT_LEVELS = new Set(HERMES_REASONING_EFFORT_IDS)
export const HERMES_EFFORT_CONFIG_ID = 'thinkpool_reasoning_effort'
const HERMES_INITIALIZE_TIMEOUT_MS = 15_000
const PLAN_SAFE_MCP_TOOLS = new Set([...HERMES_PLAN_SAFE_MCP_TOOLS, 'read_review_file'])

const HERMES_SECRET_ENV_KEY = /(?:TOKEN|SECRET|PASSWORD|PRIVATE_KEY|API_KEY|ACCESS_KEY|CREDENTIAL)/i
const HERMES_REPLAY_UPDATES = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan'])
export const hermesChildEnv = (env = {}) => Object.fromEntries(
  Object.entries(env).filter(([key]) => !HERMES_SECRET_ENV_KEY.test(key)),
)

const imageBlock = (imagePath) => {
  const ext = path.extname(imagePath).toLowerCase()
  const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg'
  return { type: 'image', mimeType, data: fs.readFileSync(imagePath).toString('base64') }
}

const modelList = (state) => (state?.availableModels || []).map((item) => ({ value: item.modelId, displayName: item.name || item.modelId, description: item.description || '' }))

const mcpDescriptor = (url) => ({ type: 'http', name: 'thinkpool', url, headers: [] })
const createAcpClient = (options) => new AcpClient(options)

export function buildHermesPromptText({ text, firstTurn = false, terminalRolePrompt, rolePrompt, roomContext, promptIndex = 0, forceFullReminder = false, turnCause = null } = {}) {
  const context = typeof roomContext === 'function' ? roomContext() : roomContext
  const inThinkPoolRoom = !!(terminalRolePrompt || rolePrompt || context)
  const fullReminder = usesFullThinkPoolReminder({ promptIndex, forceFull: forceFullReminder, turnCause })
  const preamble = [
    firstTurn || fullReminder ? terminalRolePrompt : '',
    inThinkPoolRoom ? buildThinkPoolTurnGuidance({ text, promptIndex, forceFull: forceFullReminder, turnCause }) : '',
    firstTurn || fullReminder ? rolePrompt : '',
    context,
  ].filter(Boolean).join('\n\n')
  const body = String(text ?? '')
  return preamble ? `${preamble}\n\n${body}` : body
}

const permissionOutcome = (decision, options = []) => {
  if (decision === 'deny' || !decision) return { outcome: 'cancelled' }
  const preferred = decision === 'always'
    ? ['allow_always', 'allow_session', 'allow_once']
    : ['allow_once', 'allow_session', 'allow_always']
  const option = preferred.map((kind) => options.find((item) => item.kind === kind || item.optionId === kind)).find(Boolean)
    || options.find((item) => String(item.kind || '').startsWith('allow'))
  return option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' }
}

export function startHermesSession({
  cwd, model, resume, env = process.env, mode = 'default', onEvent, requestPermission,
  roomContext, terminalRolePrompt, rolePrompt, mcpServers, requiredMcpTools = [], prepareCwd = null,
  command = HERMES_COMMAND, args = ['acp'], clientFactory = createAcpClient,
  mcpHttpFactory = startCodexMcpHttp, lazy = false, hermesRole = null,
  crossPostGate = null, didSpawnTarget = null, crossRoomPostGate = null, effort = 'high',
  admitStart = null, onTurnStart = null, onNativeTitle = null, spawned = false,
} = {}) {
  let activeCwd = cwd
  const requestedModel = model || null
  let activeModel = requestedModel
  let activeMode = HERMES_SUPPORTED_MODES.has(mode) ? mode : 'default'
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
  const selectRoomContext = createRoomContextSelector(roomContext)
  let stderrTail = ''
  let promptChain = Promise.resolve()
  let activeTurnId = 0
  const abortedTurns = new Set()
  let retireClient = () => {}
  let resuming = false
  let inventoryProbe = null
  let modelSwitchPending = false
  let bootCancelled = false
  let suppressNextSessionPublish = false
  let activeEffort = effort === null ? null : (HERMES_EFFORT_LEVELS.has(effort) ? effort : 'high')
  const queuedTurns = []
  let drainingQueuedTurns = false
  let queueDrainPending = false
  const policyRole = hermesRole || hermesRoleFor({})

  const effectivePolicyRole = () => activeMode === 'plan' ? 'plan' : policyRole
  const effectiveMcpTools = () => activeMode === 'plan'
    ? requiredMcpTools.filter((name) => PLAN_SAFE_MCP_TOOLS.has(name))
    : requiredMcpTools
  const acpModeFor = (value) => value === 'acceptEdits'
    ? 'accept_edits'
    : value === 'bypassPermissions'
      ? 'dont_ask'
      : 'default'

  const emit = createCumulativeEventRelay((event) => { try { onEvent?.(event) } catch { /* consumer isolation */ } })

  const thinkpoolPeerTool = (name) => {
    const lower = String(name || '').toLowerCase()
    return [...HERMES_PLAN_SAFE_MCP_TOOLS, 'post_to_terminal', 'post_to_session', HERMES_QUESTION_MCP_TOOL, ROOM_FILE_DELIVERY_TOOL]
      .find((candidate) => lower === candidate || lower === `mcp__thinkpool__${candidate}` || lower === `mcp_thinkpool_${candidate}`) || null
  }

  async function onRequest(method, params, requestId) {
    if (method !== 'session/request_permission') throw Object.assign(new Error(`Unsupported ACP client method: ${method}`), { code: -32601 })
    const tool = hermesToolFor(params.toolCall || mapper?.tools.get(params.toolCallId) || {})
    const peerTool = thinkpoolPeerTool(tool.name)
    // Hermes may name thinkpool tools `mcp_thinkpool_<tool>`; classify them under
    // Claude's canonical `mcp__thinkpool__<tool>` so the shared risk table applies
    // (update_profile is owner-gated and undoable, and propose_profile only offers:
    // both low risk, no card, as in Claude).
    const toolName = peerTool ? `mcp__thinkpool__${peerTool}` : String(tool.name || '').replace(/^mcp_thinkpool_/i, 'mcp__thinkpool__')
    const card = {
      id: `hermes-perm:${requestId}`,
      toolName,
      input: tool.input,
      risk: peerTool?.startsWith('post_to_') ? 'high' : classifyRisk(toolName, tool.input),
    }
    const catastrophe = inspectCatastrophicTool({ toolName: card.toolName, input: card.input, cwd: activeCwd })
    if (catastrophe.blocked) return { outcome: { outcome: 'cancelled' } }
    // ACP's native modes currently govern edit proposals only. thinkpool's
    // permission chip is the cross-runtime authority, so apply the same pure
    // mode policy Claude uses before raising a durable room card. Structural
    // role schemas still win: bypass can auto-allow a request, but it cannot
    // restore a tool that the process-local Hermes policy never exposed.
    // Match Claude/Codex peer semantics before the generic permission matrix.
    // Paired-room reads are always read-only, including in Plan. Same-room posts
    // honor bypass/ownership after their bridge gate. Cross-room posts always
    // retain sender consent—even in bypass—because the target has a second card.
    if (HERMES_PLAN_SAFE_MCP_TOOLS.includes(peerTool)) {
      return { outcome: permissionOutcome('allow', params.options) }
    }
    // The question tool creates its own durable human-input card. Requiring a
    // permission card before it can create that card deadlocks the interaction.
    if (peerTool === HERMES_QUESTION_MCP_TOOL) {
      return { outcome: permissionOutcome('allow', params.options) }
    }
    if (peerTool === ROOM_FILE_DELIVERY_TOOL) {
      return { outcome: permissionOutcome('allow', params.options) }
    }
    if (peerTool === 'post_to_terminal') {
      const gate = crossPostGate ? crossPostGate(tool.input?.terminal) : { ok: true }
      if (!gate.ok) return { outcome: { outcome: 'cancelled' } }
      // A spawned lane never cross-posts (spawned-lane-policy.mjs). Gate BEFORE
      // the bypass-mode auto-allow below, which would otherwise let it through.
      if (spawned) return { outcome: { outcome: 'cancelled' } }
      const spawnedByMe = didSpawnTarget ? !!didSpawnTarget(tool.input?.terminal) : false
      if (!crossPostNeedsCard({ mode: activeMode, spawnedByMe })) {
        return { outcome: permissionOutcome('allow', params.options) }
      }
    }
    if (peerTool === 'post_to_session') {
      const gate = crossRoomPostGate ? crossRoomPostGate() : { ok: true }
      if (!gate.ok) return { outcome: { outcome: 'cancelled' } }
      // A spawned lane never cross-posts (spawned-lane-policy.mjs).
      if (spawned) return { outcome: { outcome: 'cancelled' } }
      let decision = 'deny'
      try { decision = await requestPermission?.(card) } catch { /* fail closed */ }
      return { outcome: permissionOutcome(decision, params.options) }
    }
    if (activeMode === 'plan') return { outcome: { outcome: 'cancelled' } }
    if (autoAllow({ toolName: card.toolName, input: card.input, mode: activeMode, cwd: activeCwd })) {
      return { outcome: permissionOutcome('allow', params.options) }
    }
    let decision = 'deny'
    try { decision = await requestPermission?.(card) } catch { /* fail closed */ }
    return { outcome: permissionOutcome(decision, params.options) }
  }

  function onNotification(method, params) {
    if (method !== 'session/update') return
    const update = params?.update || params
    if (inventoryProbe) {
      if (update?.sessionUpdate === 'agent_message_chunk' && update?.content?.type === 'text') {
        inventoryProbe.push(String(update.content.text || ''))
        return
      }
      // `/tools` is a local readiness transaction, but Hermes can publish its
      // command catalog (and other session chrome) concurrently with that
      // response. Suppress only the probe's assistant text; dropping every
      // notification here made the real native catalog disappear permanently.
    }
    if (resuming && HERMES_REPLAY_UPDATES.has(update?.sessionUpdate)) return
    mapper?.push(params)
  }

  async function probeMcpTools() {
    const required = [...new Set((Array.isArray(effectiveMcpTools()) ? effectiveMcpTools() : [])
      .map((name) => String(name || '').trim()).filter(Boolean))]
    // Direct runtime tests and unscoped upstream callers have no bridge role
    // contract to prove. Every bridge-created Hermes lane supplies its required
    // MCP list; only those lanes enter the exact-inventory transaction.
    if (!required.length && effectivePolicyRole() !== 'plan') return { inventory: '', missing: [], forbidden: [] }
    const exact = hermesExactInventory(effectivePolicyRole(), { mcpTools: required })
    const allowedBuiltins = exact.builtinTools
    const requiredBuiltins = exact.requiredBuiltinTools
    const expectedMcp = exact.mcpTools
    const chunks = []
    inventoryProbe = chunks
    try {
      await client.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: '/tools' }],
        messageId: randomUUID(),
      }, 30_000)
    } finally { inventoryProbe = null }
    const inventory = chunks.join('')
    const has = (name) => new RegExp(`(?:^|[^a-z0-9_])${name}(?:$|[^a-z0-9_])`, 'i').test(inventory)
    const mcpNames = [...inventory.matchAll(/\bmcp(?:__|_)[a-z0-9_]+/gi)].map((item) => item[0])
    const expectedMcpNames = new Set(expectedMcp.flatMap((name) => [`mcp__thinkpool__${name}`, `mcp_thinkpool_${name}`]))
    const unexpectedMcp = [...new Set(mcpNames.filter((name) => !expectedMcpNames.has(name)))]
    // This is a zero-inference ACP inventory command. It proves the complete
    // role schema (required built-ins plus exactly this lane's thinkpool MCP
    // set). Optional provider/browser capabilities may be absent, but any
    // presented builtin outside the role allowlist is still a hard failure.
    return {
      inventory,
      missing: [
        ...requiredBuiltins.filter((name) => !has(name)),
        ...expectedMcp.filter((name) => !has(`mcp__thinkpool__${name}`) && !has(`mcp_thinkpool_${name}`)),
      ],
      forbidden: [
        ...exact.allBuiltinTools.filter((name) => !allowedBuiltins.includes(name) && has(name)),
        ...unexpectedMcp,
      ],
    }
  }

  async function assertMcpReadiness() {
    const probe = await probeMcpTools()
    if (!probe.missing.length && !probe.forbidden.length) return probe
    const details = [probe.missing.length ? `missing ${probe.missing.join(', ')}` : '', probe.forbidden.length ? `forbidden ${probe.forbidden.join(', ')}` : ''].filter(Boolean).join('; ')
    throw new Error(`Hermes thinkpool MCP readiness failed; ${details}`)
  }

  async function boot() {
    if (ended) throw new Error('Hermes session is closed')
    if (crashed) throw new Error('Hermes ACP process crashed; this lane must be restarted before sending another turn')
    if (client?.alive && mapper) return
    if (starting) return starting
    const gate = typeof admitStart === 'function' ? admitStart() : { ok: true }
    if (gate?.ok === false) throw new Error(gate.reason || 'Host memory is critically low. This Hermes runtime was not started.')
    starting = (async () => {
      if (!started && prepareCwd) {
        try { activeCwd = prepareCwd() || activeCwd } catch { /* retain original cwd */ }
      }
      const thinkpool = mcpServers?.thinkpool
      if (thinkpool && !mcpHttp) mcpHttp = await mcpHttpFactory({ sdkServer: thinkpool })
      let childEnv = hermesChildEnv(env)
      let launchCommand = command
      let launchArgs = args
      // The bridge advertises Hermes only after this probe, but lazy lanes may
      // boot much later. Re-check immediately before every real ACP process so
      // a removed/changed delegation hook cannot ride a stale startup verdict.
      if (command === HERMES_COMMAND && clientFactory === createAcpClient) {
        // A failed refresh keeps the installed guard, which the probe still checks.
        try { refreshHermesCatastrophicGuard() } catch (error) { process.stderr.write(`  ◇ Hermes guard refresh failed: ${error?.message || error}\n`) }
        const profile = probeHermesRuntime({ command, env: childEnv, strictBootstrap: true })
        if (!profile.available) throw new Error(`Hermes profile safety check failed: ${profile.reason || 'runtime unavailable'}`)
        // The executable is the installed venv Python, never the mutable
        // profile wrapper. HERMES_HOME is the probe-verified isolated profile.
        launchCommand = profile.python
        launchArgs = [profile.bootstrap]
        childEnv = {
          ...childEnv,
          ...hermesProjectSkillEnv(activeCwd),
          HERMES_HOME: profile.profile,
          THINKPOOL_HERMES_ACP_POLICY: hermesPolicyEnv(effectivePolicyRole(), { mcpTools: effectiveMcpTools() }),
        }
      }
      let retired = false
      retireClient = () => { retired = true }
      const initializeParams = {
        protocolVersion: HERMES_ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'thinkpool-pair', title: 'thinkpool Code', version: '1' },
      }
      let initialized
      // Cold Hermes imports take 6–9 seconds on the supported host, and the
      // production ENOSPC incident pushed one child just beyond the old 10s
      // cliff. Initialization is pre-session and pre-inference, so one fresh
      // process retry is safe: no prompt or tool can have executed yet.
      for (let attempt = 0; attempt < 2; attempt++) {
        retired = false
        retireClient = () => { retired = true }
        client = clientFactory({
          command: launchCommand, args: launchArgs, cwd: activeCwd, env: childEnv,
          onNotification,
          onRequest,
          onStderr: (text) => { stderrTail = (stderrTail + text).slice(-2000) },
          onClose: (error) => {
            if (ended || crashed || retired) return
            crashed = true
            turnActive = false
            emit({ kind: 'error', message: `Hermes ACP closed unexpectedly: ${error?.message || error}`, recoverable: true })
          },
        })
        client.start()
        try {
          initialized = await client.request('initialize', initializeParams, HERMES_INITIALIZE_TIMEOUT_MS)
          break
        } catch (error) {
          const retryable = !bootCancelled && attempt === 0 && /^initialize timed out\b/i.test(String(error?.message || error))
          if (!retryable) throw error
          retireClient()
          const timedOutClient = client
          client = null
          timedOutClient?.end()
          stderrTail = ''
        }
      }
      if (initialized?.protocolVersion !== HERMES_ACP_PROTOCOL_VERSION) {
        throw new Error(`Unsupported Hermes ACP protocol ${initialized?.protocolVersion ?? 'unknown'}; expected ${HERMES_ACP_PROTOCOL_VERSION}`)
      }
      const params = { cwd: path.resolve(activeCwd), mcpServers: mcpHttp ? [mcpDescriptor(mcpHttp.url)] : [] }
      mapper = new HermesEventMapper({ onEvent: emit, onTitle: onNativeTitle, sessionId, model: activeModel })
      let state
      if (sessionId) {
        if (!initialized?.agentCapabilities?.sessionCapabilities?.resume) {
          throw new Error(`Hermes session ${sessionId} cannot be resumed by this ACP release; no fresh session was substituted`)
        }
        try {
          resuming = true
          state = await client.request('session/resume', { ...params, sessionId }, 30_000)
        }
        catch (error) {
          throw new Error(`Hermes session ${sessionId} is not available; no fresh session was substituted (${error?.message || error})`)
        }
        finally { resuming = false }
      } else state = await client.request('session/new', params, 30_000)
      if (!sessionId) sessionId = state?.sessionId || null
      if (!sessionId) throw new Error('Hermes ACP did not return a session id')
      let toolProbe = await probeMcpTools()
      let missingMcpTools = toolProbe.missing
      // Hermes treats ACP-provided MCP registration as non-fatal. A transient
      // first connection can therefore leave an otherwise healthy session with
      // only built-in tools. Re-running the released resume lifecycle retries
      // registration without inventing a new native identity. Bound this to one
      // retry, then fail closed before any user prompt reaches a tool-less lane.
      if (missingMcpTools.length && initialized?.agentCapabilities?.sessionCapabilities?.resume) {
        try {
          resuming = true
          state = await client.request('session/resume', { ...params, sessionId }, 30_000)
        } finally { resuming = false }
        toolProbe = await probeMcpTools()
        missingMcpTools = toolProbe.missing
      }
      if (missingMcpTools.length || toolProbe.forbidden.length) {
        const details = [missingMcpTools.length ? `missing ${missingMcpTools.join(', ')}` : '', toolProbe.forbidden.length ? `forbidden ${toolProbe.forbidden.join(', ')}` : ''].filter(Boolean).join('; ')
        throw new Error(`Hermes thinkpool MCP readiness failed; ${details}`)
      }
      const serverModel = state?.models?.currentModelId || null
      activeModel = requestedModel || serverModel || activeModel
      // A spawned Hermes worker may be pinned to an exact model from its parent's
      // ACP catalog. Acknowledge that model BEFORE publishing the initial system/
      // models events; otherwise the worker runs the requested model while the UI
      // and persisted resume record lie that it still uses the profile default.
      if (requestedModel) {
        await client.request('session/set_model', { sessionId, modelId: activeModel })
        await assertMcpReadiness()
      }
      // The bootstrap owns this config id and applies it to the process-local
      // agent.  Send it on new, resume and reconstructed sessions; it never
      // touches Hermes' shared profile/config.yaml.
      if (activeEffort) await client.request('session/set_config_option', { sessionId, configId: HERMES_EFFORT_CONFIG_ID, value: activeEffort })
      const publishedModels = state?.models
        ? { ...state.models, currentModelId: activeModel }
        : activeModel ? { currentModelId: activeModel, availableModels: [] } : state?.models
      if (!suppressNextSessionPublish) {
        mapper.startSession({ sessionId, models: publishedModels, modes: state?.modes, commands: [] })
      } else {
        // A Plan transition recreates only the ACP process so its tool schema
        // can become structurally read-only. Keep the room transcript/catalog
        // stable while the fresh mapper resumes the same native session.
        mapper.sessionId = sessionId
        mapper.model = activeModel
        suppressNextSessionPublish = false
      }
      started = true
      const acpMode = acpModeFor(activeMode)
      if (state?.modes?.availableModes?.some((item) => item.id === acpMode) && state.modes.currentModeId !== acpMode) {
        await client.request('session/set_mode', { sessionId, modeId: acpMode })
      }
      emit({ kind: 'capabilities', runtime: 'hermes', protocol: 'acp', protocolVersion: initialized?.protocolVersion, capabilities: initialized?.agentCapabilities || {}, models: modelList(state?.models), flow: command === HERMES_COMMAND && clientFactory === createAcpClient })
    })().catch(async (error) => {
      crashed = true
      client?.end()
      try { await mcpHttp?.close() } catch { /* startup cleanup */ }
      mcpHttp = null
      if (!bootCancelled) emit({ kind: 'error', message: `Hermes ACP startup failed: ${error?.message || error}${stderrTail ? `: ${stderrTail.trim().slice(-240)}` : ''}`, recoverable: true })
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

  async function restartAfterCancelledResponseFailure() {
    const oldClient = client
    retireClient()
    client = null
    mapper = null
    oldClient?.end()
    await boot()
  }

  function promptBlocks(text, options = {}, { promptIndex = 0, forceFull = false } = {}) {
    const rawText = String(text)
    // Hermes handles /steer, /queue, /compact and /reset only when the slash is
    // the first character of a pure-text prompt.
    if (/^\s*\//.test(rawText)) return [{ type: 'text', text: rawText }]
    const turnCause = options?.turnCause || null
    const fullReminder = usesFullThinkPoolReminder({ promptIndex, forceFull, turnCause })
    const blocks = [{ type: 'text', text: buildHermesPromptText({
      text: rawText,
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

  async function runPrompt(text, options = {}, { steering = false, turnId = activeTurnId, promptIndex = 0, forceFull = false } = {}) {
    try { await boot() }
    catch (error) {
      if (abortedTurns.has(turnId)) return { stopReason: 'cancelled' }
      throw error
    }
    if (abortedTurns.has(turnId)) return { stopReason: 'cancelled' }
    const body = steering ? `/steer ${String(text)}` : String(text)
    let result
    try {
      result = await client.request('session/prompt', {
        sessionId,
        prompt: promptBlocks(body, options, { promptIndex, forceFull }),
        messageId: randomUUID(),
      }, 0)
    } catch (error) {
      // Hermes 0.18.2 successfully interrupts the model/tool, then its ACP
      // prompt handler can reject with Internal error while constructing the
      // cancelled response. The bridge already owns the canonical aborted
      // boundary below, so a late response failure for that exact turn is not a
      // second turn failure. Process-close errors still surface through onClose.
      if (abortedTurns.has(turnId)) {
        // Hermes 0.18.2 throws before clearing its transient is_running flag.
        // Resume the same persisted session in a fresh per-lane ACP process so
        // the next queued prompt cannot disappear into that stale runtime queue.
        if (!ended) await restartAfterCancelledResponseFailure()
        return { stopReason: 'cancelled' }
      }
      throw error
    }
    if (!steering) {
      if (abortedTurns.has(turnId)) return result
      turnActive = false
      firstTurn = false
      const compact = /^\s*\/compact\b/i.test(String(text || '')) ? mapper.compactOutcome() : null
      if (compact) emit({ kind: 'compaction', trigger: 'manual', ...compact })
      const reasoning = String(text || '').match(/^\s*\/reasoning\s+(low|medium|high|xhigh|max|none|reset)\s*$/i)
      if (reasoning) {
        const requested = reasoning[1].toLowerCase()
        const confirmed = requested === 'reset'
          ? /Session reasoning reset to model default/i.test(mapper.text)
          : new RegExp(`Session reasoning set to ${requested}`, 'i').test(mapper.text)
        if (confirmed) {
          activeEffort = requested === 'reset' ? null : requested
          emit({ kind: 'effort', level: activeEffort })
        }
      }
      // Reserve the idle-looking result boundary for the existing FIFO before
      // publishing it. An onEvent consumer can synchronously submit a new turn
      // from the result callback; without this latch that turn starts ahead of
      // already-queued work and violates /queue order.
      queueDrainPending = queuedTurns.length > 0 && !ended && !abortedTurns.has(turnId)
      mapper.finishTurn({ stopReason: result?.stopReason, usage: result?.usage })
      if (queueDrainPending) void drainQueuedTurns()
    }
    return result
  }

  async function drainQueuedTurns() {
    if (drainingQueuedTurns || ended || turnActive) return
    drainingQueuedTurns = true
    try {
      while (queuedTurns.length && !ended && !turnActive) {
        queueDrainPending = false
        const next = queuedTurns.shift()
        const turnId = ++activeTurnId
        turnActive = true
        try { onTurnStart?.(next.options || {}) } catch { /* observer cannot break the FIFO */ }
        try { await runPrompt(next.text, next.options, { steering: false, turnId, promptIndex: next.promptIndex, forceFull: next.forceFull }) }
        catch (error) { turnActive = false; emit({ kind: 'error', message: `Hermes queued turn failed: ${error?.message || error}`, recoverable: true }) }
      }
    } finally { drainingQueuedTurns = false; queueDrainPending = false }
  }

  if (!lazy) queueMicrotask(() => { void boot().catch(() => {}) })

  return {
    get sessionId() { return sessionId },
    get turnActive() { return turnActive },
    get queuedDepth() { return queuedTurns.length },
    get canSteer() { return !!client?.alive },
    get started() { return started },
    get models() { return [] },
    get effort() { return activeEffort },
    sendTurn(text, options = {}) {
      if (ended) return false
      if (!client?.alive && !starting) {
        const gate = typeof admitStart === 'function' ? admitStart() : { ok: true }
        if (gate?.ok === false) {
          emit({ kind: 'error', message: gate.reason || 'Host memory is critically low. This Hermes runtime was not started.', recoverable: true })
          return false
        }
      }
      const promptIndex = userPromptNo++
      const thisTurnForceFull = forceFullReminder
      forceFullReminder = /^\s*\/(?:compact|reset|clear)\b/i.test(String(text || ''))
      // A crash never replays work by itself. A later explicit turn is the
      // authority to launch a fresh ACP process and resume the same native
      // session id; this is the recovery path the old permanent latch blocked.
      reviveAfterExplicitRetry()
      const queued = String(text || '').match(/^\s*\/queue\s+([\s\S]+)$/i)
      // A result callback may arrive after turnActive fell but before the FIFO
      // drain claimed the next queued item. Keep any new human turn behind the
      // already-visible queue instead of letting that micro-window reorder it.
      if (queueDrainPending) {
        queuedTurns.push({ text: queued ? queued[1] : String(text || ''), options, promptIndex, forceFull: thisTurnForceFull })
        emit({ kind: 'queue-add', queued: true, depth: queuedTurns.length })
        return true
      }
      // A busy prompt is a genuine ACP /steer call and may run concurrently.
      if (turnActive) {
        if (queued) {
          queuedTurns.push({ text: queued[1], options, promptIndex, forceFull: thisTurnForceFull })
          emit({ kind: 'queue-add', queued: true, depth: queuedTurns.length })
          return true
        }
        const turnId = activeTurnId
        void runPrompt(text, options, { steering: true, turnId, promptIndex, forceFull: thisTurnForceFull }).catch((error) => emit({ kind: 'error', message: `Hermes steering failed: ${error?.message || error}`, recoverable: true }))
        return true
      }
      const turnId = ++activeTurnId
      // Claim the turn synchronously, before the cold safety probe/import. The
      // room can now show Thinking + Stop for the whole accepted lifecycle.
      turnActive = true
      promptChain = promptChain.then(() => runPrompt(text, options, { steering: false, turnId, promptIndex, forceFull: thisTurnForceFull })).catch((error) => {
        turnActive = false
        emit({ kind: 'error', message: `Hermes turn failed: ${error?.message || error}`, recoverable: true })
      })
      return true
    },
    // End only the per-lane ACP process after a completed spawned-worker turn.
    // The native session id and room transcript stay intact, so boot() resumes
    // the same session when a later turn reacquires host capacity.
    async park() {
      if (ended || turnActive || queuedTurns.length || queueDrainPending || drainingQueuedTurns || modelSwitchPending || starting) return false
      try { await promptChain } catch { /* the terminal boundary already surfaced failure */ }
      if (ended || turnActive || queuedTurns.length || queueDrainPending || drainingQueuedTurns || modelSwitchPending || starting) return false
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
      queuedTurns.length = 0
      queueDrainPending = false
      const turnId = activeTurnId
      abortedTurns.add(turnId)
      // Bound retained turn ids while preserving any concurrent /steer request
      // that may settle after the primary prompt response.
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
      if (!sessionId || !client?.alive) {
        finishAbortedTurn()
        await promptChain.catch(() => {})
        return
      }
      finishAbortedTurn()
      await client.notify('session/cancel', { sessionId }).catch((error) => {
        // Never display a stopped lane while the un-cancelled Hermes process
        // might still be executing. A transport failure tears down the ACP
        // process and makes the lane honestly non-resumable until restart.
        crashed = true
        client?.end()
        emit({ kind: 'error', message: `Hermes cancellation delivery failed; ACP process stopped: ${error?.message || error}`, recoverable: true })
      })
      // The ACP cancellation notification is not itself the completion edge.
      // Wait for the active prompt promise to unwind (including the 0.18.2
      // cancelled-response recovery) before a bridge queue flush starts anew.
      await promptChain.catch(() => {})
    },
    end() {
      ended = true
      turnActive = false
      emit.cancel()
      queuedTurns.length = 0
      queueDrainPending = false
      if (sessionId && client?.alive) void client.request('session/close', { sessionId }, 1500).catch(() => {}).finally(() => client?.end())
      else client?.end()
      void mcpHttp?.close().catch(() => {})
    },
    setModel(nextModel) {
      if (!nextModel || turnActive || modelSwitchPending) return false
      const requested = String(nextModel)
      modelSwitchPending = true
      void boot().then(() => client.request('session/set_model', { sessionId, modelId: requested })).then(async () => {
        // 0.18.2 reconstructs state.agent during set_model.  The bootstrap
        // re-registers its MCP; this independent zero-inference /tools check is
        // the transaction's acknowledgement boundary.
        await assertMcpReadiness()
        if (ended) return
        activeModel = requested
        if (mapper) mapper.model = activeModel
        emit({ kind: 'model-switch', status: 'success', model: activeModel, requested })
      }).catch((error) => { if (!ended) emit({ kind: 'model-switch', status: 'failed', model: activeModel, requested, message: `Hermes model switch failed: ${error?.message || error}` }) })
        .finally(() => { modelSwitchPending = false })
      return true
    },
    setMode(nextMode) {
      if (turnActive || !HERMES_SUPPORTED_MODES.has(nextMode)) return false
      const priorMode = activeMode
      const changesPolicySchema = (priorMode === 'plan') !== (nextMode === 'plan')
      if (changesPolicySchema) {
        // Plan is stronger than an approval preference: it removes terminal,
        // process, write, patch, browser, and execution schemas. ACP modes alone
        // cannot do that, so resume the exact native session in a fresh process
        // under the bridge-owned read-only policy.
        activeMode = nextMode
        suppressNextSessionPublish = started
        if (started) {
          retireClient()
          const oldClient = client
          client = null
          mapper = null
          started = false
          crashed = false
          stderrTail = ''
          oldClient?.end()
        }
        void boot().then(() => emit({ kind: 'mode', mode: activeMode })).catch((error) => {
          activeMode = priorMode
          suppressNextSessionPublish = false
          emit({ kind: 'error', message: `Hermes mode switch failed: ${error?.message || error}`, recoverable: true })
        })
        return true
      }
      void boot().then(() => client.request('session/set_mode', { sessionId, modeId: acpModeFor(nextMode) })).then(() => {
        activeMode = nextMode
        emit({ kind: 'mode', mode: activeMode })
      }).catch((error) => emit({ kind: 'error', message: `Hermes mode switch failed: ${error?.message || error}`, recoverable: true }))
      return true
    },
    setEffort(nextEffort) {
      if (turnActive || !HERMES_EFFORT_LEVELS.has(nextEffort)) return false
      const requested = String(nextEffort)
      void boot().then(() => client.request('session/set_config_option', { sessionId, configId: HERMES_EFFORT_CONFIG_ID, value: requested })).then(() => {
        activeEffort = requested
        emit({ kind: 'effort', level: activeEffort })
      }).catch((error) => emit({ kind: 'error', message: `Hermes reasoning change failed: ${error?.message || error}`, recoverable: true }))
      return true
    },
    clearContext() {
      if (turnActive) return false
      return this.sendTurn('/reset')
    },
    warm() { void boot().catch(() => {}) },
  }
}
