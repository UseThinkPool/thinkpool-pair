// Hermes Agent structured runtime over the official ACP stdio transport.
// Implements the same narrow session contract as claude-session/codex-session.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { AcpClient } from './acp-client.mjs'
import { HermesEventMapper, canonicalHermesToolName, hermesToolFor } from './hermes-event-mapper.mjs'
import { hermesGatewayGuardProblem, probeHermesRuntime } from './hermes-probe.mjs'
import { hermesGuardPath, pruneHermesLanePolicies, refreshHermesCatastrophicGuard, removeHermesLanePolicy, trustHermesProjectSkills, writeHermesLanePolicy } from './hermes-setup.mjs'
import { HERMES_PLAN_SAFE_MCP_TOOLS, HERMES_QUESTION_MCP_TOOL, hermesExactInventory, hermesGatewayLanePolicy, hermesPolicyEnv, hermesRoleFor } from './hermes-policy.mjs'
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
// Hermes 1.x has a native effort option. It accepts an unknown option id without
// an error and changes nothing, so the id must match the running generation.
export const HERMES_GATEWAY_EFFORT_CONFIG_ID = 'reasoning_effort'
const HERMES_INITIALIZE_TIMEOUT_MS = 15_000
// The first 1.x client after an idle spell also starts Hermes' gateway process.
const HERMES_GATEWAY_START_TIMEOUT_MS = 90_000
// Hermes 1.x executes ANY registered slash command, including ones that turn its
// approvals off (/yolo). Only these reach it as commands; other slash text is
// delivered as an ordinary message, which is what 0.x did with unknown commands.
// /queue and /steer are missing because Hermes runs a command nested inside them
// (`/queue /yolo`); the bridge unwraps them and applies the same rule to the rest.
const GATEWAY_COMMAND = /^\s*\/(?:(?:help|tools|context|usage|status|version|retry|model)\s*$|(?:compact|compress|title|undo)(?=\s|$)|model\s+nous:\S+\s*$|reasoning\s+(?:none|minimal|low|medium|high|xhigh|max|ultra|reset)\s*$)/i
// Python's strip() removes more leading characters than \s matches.
// eslint-disable-next-line no-control-regex
const LEADING_SLASH = /^[\s\u0000-\u001f\u0085\u200b-\u200f\u2060\ufeff]*\//
const gatewayText = (text) => {
  const body = String(text).replace(/^\s*(?:\/(?:queue|steer)\s+)+/i, '')
  return LEADING_SLASH.test(body) && !GATEWAY_COMMAND.test(body) && !GATEWAY_RESET.test(body) ? `The user wrote:\n${body}` : body
}
const GATEWAY_RESET = /^\s*\/(?:reset|clear|new)\s*$/i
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
  resolveRuntime = null,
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
  // Set at boot when the installed Hermes is 1.x: the probe's verified profile.
  let gateway = null
  let policySessionId = null

  const effectivePolicyRole = () => activeMode === 'plan' ? 'plan' : policyRole
  const effectiveMcpTools = () => activeMode === 'plan'
    ? requiredMcpTools.filter((name) => PLAN_SAFE_MCP_TOOLS.has(name))
    : requiredMcpTools
  const acpModeFor = (value) => value === 'acceptEdits'
    ? 'accept_edits'
    : value === 'bypassPermissions'
      ? 'dont_ask'
      : 'default'

  // Hermes 1.x keeps the agent in its own process, so the lane's permissions live
  // in a file its tool hook reads. Removing the file stops every further tool.
  function publishLanePolicy() {
    if (policySessionId && policySessionId !== sessionId) withdrawLanePolicy()
    writeHermesLanePolicy(sessionId, hermesGatewayLanePolicy(effectivePolicyRole(), { mcpTools: effectiveMcpTools(), cwd: path.resolve(activeCwd) }), { env })
    policySessionId = sessionId
  }
  function withdrawLanePolicy() {
    try { removeHermesLanePolicy(policySessionId, { env }) } catch { /* the guard still refuses once this bridge exits */ }
    policySessionId = null
  }
  const nousModels = (models) => models && gateway
    ? { ...models, availableModels: (models.availableModels || []).filter((item) => String(item.modelId || '').toLowerCase().startsWith(gateway.modelPrefix)) }
    : models
  const effortConfigId = () => gateway ? HERMES_GATEWAY_EFFORT_CONFIG_ID : HERMES_EFFORT_CONFIG_ID
  const effortOption = (state) => (state?.configOptions || []).find((item) => item.id === HERMES_GATEWAY_EFFORT_CONFIG_ID)
  async function applyEffort(value) {
    const response = await client.request('session/set_config_option', { sessionId, configId: effortConfigId(), value }, gateway ? 30_000 : undefined)
    if (gateway && effortOption(response)?.currentValue !== value) throw new Error(`Hermes did not accept effort ${value}`)
  }

  const emit = createCumulativeEventRelay((event) => { try { onEvent?.(event) } catch { /* consumer isolation */ } })

  const thinkpoolPeerTool = (name) => {
    const lower = String(name || '').toLowerCase()
    return [...HERMES_PLAN_SAFE_MCP_TOOLS, 'post_to_terminal', 'post_to_session', HERMES_QUESTION_MCP_TOOL, ROOM_FILE_DELIVERY_TOOL]
      .find((candidate) => lower === candidate || lower === `mcp__thinkpool__${candidate}` || lower === `mcp_thinkpool_${candidate}`) || null
  }

  // 1.x reads `cancelled` as "this client did not answer" and keeps the card, and
  // the turn, waiting. A refusal must pick its reject option.
  async function onRequest(method, params, requestId) {
    const response = await decideRequest(method, params, requestId)
    if (!gateway || response?.outcome?.outcome !== 'cancelled') return response
    const reject = params.options?.find((item) => item.kind === 'reject_once') || params.options?.find((item) => String(item.kind || '').startsWith('reject'))
    return reject ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : response
  }

  async function decideRequest(method, params, requestId) {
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
    if (gateway) return gatewayInventory(inventory, required)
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

  // 1.x lists the lane's MCP tools only after the first turn builds the agent, so
  // before that the proof is that Hermes read our server's tool list. Tools the role
  // may not use can still be listed; the hook refuses them.
  function gatewayInventory(inventory, required) {
    const listed = new Set(inventory.match(/[a-z][a-z0-9_]+/gi) || [])
    const policy = hermesGatewayLanePolicy(effectivePolicyRole(), { mcpTools: required, cwd: activeCwd })
    const mcp = [...listed].filter((name) => name.startsWith('mcp_'))
    const own = mcp.map((name) => canonicalHermesToolName(name)).filter((name) => name.startsWith('mcp__thinkpool__'))
    const missingMcp = own.length
      ? policy.mcpTools.filter((name) => !own.includes(`mcp__thinkpool__${name}`))
      : (required.length && !(mcpHttp?.toolListRequests > 0) ? policy.mcpTools : [])
    return {
      inventory,
      missing: [...policy.requiredBuiltinTools.filter((name) => !listed.has(name)), ...missingMcp],
      forbidden: [
        ...['delegate_task', 'session_search'].filter((name) => listed.has(name)),
        ...mcp.filter((name) => !canonicalHermesToolName(name).startsWith('mcp__thinkpool__')),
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
      gateway = null
      if (resolveRuntime || (command === HERMES_COMMAND && clientFactory === createAcpClient)) {
        // A failed refresh keeps the installed guard, which the probe still checks.
        if (!resolveRuntime) try { refreshHermesCatastrophicGuard() } catch (error) { process.stderr.write(`  ◇ Hermes guard refresh failed: ${error?.message || error}\n`) }
        const profile = resolveRuntime ? resolveRuntime({ env: childEnv }) : probeHermesRuntime({ command, env: childEnv, strictBootstrap: true })
        if (!profile.available) throw new Error(`Hermes profile safety check failed: ${profile.reason || 'runtime unavailable'}`)
        if (profile.gateway) {
          // The guard reads policies beside itself; both ends must mean one folder.
          if (profile.guardPath !== hermesGuardPath({ env })) throw new Error('Hermes profile safety check failed: the installed lane guard belongs to another data folder')
          gateway = profile
          pruneHermesLanePolicies({ env })
          try { trustHermesProjectSkills(activeCwd, profile.configPath) } catch (error) { process.stderr.write(`  ◇ Hermes project skills unavailable: ${error?.message || error}\n`) }
        }
        // The executable is the installed venv Python, never the mutable
        // profile wrapper. HERMES_HOME is the probe-verified isolated profile.
        if (!gateway) {
          launchCommand = profile.python
          launchArgs = [profile.bootstrap]
          childEnv = {
            ...childEnv,
            ...hermesProjectSkillEnv(activeCwd),
            HERMES_HOME: profile.profile,
            THINKPOOL_HERMES_ACP_POLICY: hermesPolicyEnv(effectivePolicyRole(), { mcpTools: effectiveMcpTools() }),
          }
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
            withdrawLanePolicy()
            emit({ kind: 'error', message: `Hermes ACP closed unexpectedly: ${error?.message || error}`, recoverable: true })
          },
        })
        client.start()
        try {
          initialized = await client.request('initialize', initializeParams, gateway ? HERMES_GATEWAY_START_TIMEOUT_MS : HERMES_INITIALIZE_TIMEOUT_MS)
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
      const openTimeout = gateway ? HERMES_GATEWAY_START_TIMEOUT_MS : 30_000
      if (sessionId) {
        if (!initialized?.agentCapabilities?.sessionCapabilities?.resume) {
          throw new Error(`Hermes session ${sessionId} cannot be resumed by this ACP release; no fresh session was substituted`)
        }
        try {
          resuming = true
          state = await client.request('session/resume', { ...params, sessionId }, openTimeout)
        }
        catch (error) {
          throw new Error(`Hermes session ${sessionId} is not available; no fresh session was substituted (${error?.message || error})`)
        }
        finally { resuming = false }
      } else state = await client.request('session/new', params, openTimeout)
      if (!sessionId) sessionId = state?.sessionId || null
      if (!sessionId) throw new Error('Hermes ACP did not return a session id')
      if (gateway) publishLanePolicy()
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
          state = await client.request('session/resume', { ...params, sessionId }, openTimeout)
        } finally { resuming = false }
        toolProbe = await probeMcpTools()
        missingMcpTools = toolProbe.missing
      }
      if (missingMcpTools.length || toolProbe.forbidden.length) {
        const details = [missingMcpTools.length ? `missing ${missingMcpTools.join(', ')}` : '', toolProbe.forbidden.length ? `forbidden ${toolProbe.forbidden.join(', ')}` : ''].filter(Boolean).join('; ')
        throw new Error(`Hermes thinkpool MCP readiness failed; ${details}`)
      }
      const serverModel = state?.models?.currentModelId || null
      if (gateway) {
        for (const id of [serverModel, requestedModel].filter(Boolean)) {
          if (!id.toLowerCase().startsWith(gateway.modelPrefix)) throw new Error(`thinkpool Hermes requires the Nous Portal provider, not ${id}`)
        }
        state = { ...state, models: nousModels(state.models) }
      }
      activeModel = requestedModel || serverModel || activeModel
      // A spawned Hermes worker may be pinned to an exact model from its parent's
      // ACP catalog. Acknowledge that model BEFORE publishing the initial system/
      // models events; otherwise the worker runs the requested model while the UI
      // and persisted resume record lie that it still uses the profile default.
      if (requestedModel) {
        await client.request('session/set_model', { sessionId, modelId: activeModel }, gateway ? 30_000 : undefined)
        await assertMcpReadiness()
      }
      // The bootstrap owns this config id and applies it to the process-local
      // agent.  Send it on new, resume and reconstructed sessions; it never
      // touches Hermes' shared profile/config.yaml.
      if (activeEffort) {
        // 1.x offers only the levels the current model supports.
        const offered = gateway ? (effortOption(state)?.options || []).map((item) => item.value) : null
        if (!offered || offered.includes(activeEffort)) await applyEffort(activeEffort)
        else {
          const current = effortOption(state)?.currentValue
          activeEffort = HERMES_EFFORT_LEVELS.has(current) ? current : null
          emit({ kind: 'effort', level: activeEffort })
        }
      }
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
      withdrawLanePolicy()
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

  // 1.x /reset moves the agent to an internal id it never reports, which the lane
  // policy could not follow. Open a new native session instead: same empty context.
  async function startFreshGatewaySession() {
    const oldSessionId = sessionId
    await client.request('session/close', { sessionId: oldSessionId }, 15_000).catch(() => {})
    withdrawLanePolicy()
    retireClient()
    client?.end()
    client = null
    mapper = null
    sessionId = null
    started = false
    await boot()
    mapper.push({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Conversation history cleared.' } } })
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
    const plain = gateway ? gatewayText(text) : String(text)
    const body = steering ? `/steer ${plain}` : plain
    let result
    try {
      if (gateway && !resolveRuntime) {
        // A hook that lost its approval is skipped, not failed: check before running.
        const { problem } = hermesGatewayGuardProblem({ configPath: gateway.configPath })
        if (problem) throw new Error(`Hermes safety check failed: ${problem}`)
      }
      if (gateway && !steering && GATEWAY_RESET.test(body)) {
        await startFreshGatewaySession()
        result = { stopReason: 'end_turn' }
      } else result = await client.request('session/prompt', {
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
          : new RegExp(`(?:Session reasoning set to |Reasoning effort set to \`)${requested}\\b`, 'i').test(mapper.text)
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
      withdrawLanePolicy()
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
        withdrawLanePolicy()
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
      withdrawLanePolicy()
      // 1.x stops the running turn as part of closing, which can take a few seconds.
      if (sessionId && client?.alive) void client.request('session/close', { sessionId }, gateway ? 12_000 : 1500).catch(() => {}).finally(() => client?.end())
      else client?.end()
      void mcpHttp?.close().catch(() => {})
    },
    setModel(nextModel) {
      if (!nextModel || turnActive || modelSwitchPending) return false
      const requested = String(nextModel)
      modelSwitchPending = true
      void boot().then(() => {
        if (gateway && !requested.toLowerCase().startsWith(gateway.modelPrefix)) throw new Error('thinkpool Hermes requires a Nous Portal model')
        return client.request('session/set_model', { sessionId, modelId: requested }, gateway ? 30_000 : undefined)
      }).then(async () => {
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
      if (changesPolicySchema && gateway && started) {
        // The hook reads the lane policy on every call, so rewriting it switches the
        // role at once; the native session and its process stay as they are.
        activeMode = nextMode
        void boot().then(async () => {
          publishLanePolicy()
          await client.request('session/set_mode', { sessionId, modeId: acpModeFor(nextMode) }, 30_000)
          emit({ kind: 'mode', mode: activeMode })
        }).catch((error) => {
          activeMode = priorMode
          try { publishLanePolicy() } catch { withdrawLanePolicy() }
          emit({ kind: 'error', message: `Hermes mode switch failed: ${error?.message || error}`, recoverable: true })
        })
        return true
      }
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
      void boot().then(() => applyEffort(requested)).then(() => {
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
