import path from 'node:path'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { createAcpRuntimeAdapter, startAcpAdapterClient } from './acp-runtime-adapter.mjs'
import { AcpEventMapper } from './acp-event-mapper.mjs'
import { opencodeChildEnv, opencodePermissionOutcome, opencodeRoleAdmission } from './opencode-policy.mjs'
import { probeOpenCodeRuntime } from './opencode-probe.mjs'
import { createCompatibilityProfile, projectCompatibilityProfile } from './runtime-compatibility-profile.mjs'

export const OPENCODE_COMMAND = 'opencode'
export const OPENCODE_ACP_PROTOCOL_VERSION = 1
const INITIALIZE_TIMEOUT_MS = 15_000
const adapter = createAcpRuntimeAdapter({ runtime: 'opencode', command: OPENCODE_COMMAND, capabilities: { streaming: true, permission_request: true, cancellation: true, resume: true, new_session: true, model_catalog: false, mode_catalog: false, images: true } })

const imageBlock = (imagePath) => {
  const ext = path.extname(imagePath).toLowerCase()
  const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg'
  return { type: 'image', mimeType, data: fs.readFileSync(imagePath).toString('base64') }
}

export function startOpenCodeSession({ cwd, model, resume, env = process.env, onEvent, requestPermission, command = OPENCODE_COMMAND, args = ['acp'], clientFactory = null, flowRole = null, sliceType = null, lazy = false, platform = process.platform } = {}) {
  const admission = opencodeRoleAdmission({ flowRole, sliceType })
  if (!admission.ok) throw new Error(`OpenCode runtime selection rejected: ${admission.code}`)
  let sessionId = resume || null; let client = null; let mapper = null; let started = false; let ended = false; let crashed = false; let active = false; let activeModel = model || null; let stderrTail = ''; let booting = null; let profile = null
  const emit = (event) => { try { onEvent?.(event) } catch { /* consumer isolation */ } }
  const boot = async () => {
    if (ended) throw new Error('OpenCode session is closed'); if (crashed) throw new Error('OpenCode ACP process crashed; retry starts a fresh process')
    if (client?.alive && mapper) return; if (booting) return booting
    booting = (async () => {
      if (command === OPENCODE_COMMAND && !clientFactory) { const probe = probeOpenCodeRuntime({ command, env: opencodeChildEnv(env) }); if (!probe.available) throw new Error(`OpenCode runtime unavailable: ${probe.reason}`) }
      const acpAdapter = command === OPENCODE_COMMAND ? adapter : createAcpRuntimeAdapter({ ...adapter, runtime: 'opencode', command, args })
      client = clientFactory ? clientFactory({ command, args, cwd, env: opencodeChildEnv(env), onNotification, onRequest, onStderr, onClose }) : startAcpAdapterClient(acpAdapter, { cwd, env: opencodeChildEnv(env), onNotification, onRequest, onStderr, onClose })
      client.start()
      const initialized = await client.request('initialize', { protocolVersion: OPENCODE_ACP_PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'thinkpool-pair', title: 'thinkpool Code', version: '1' } }, INITIALIZE_TIMEOUT_MS)
      if (initialized?.protocolVersion !== OPENCODE_ACP_PROTOCOL_VERSION) throw new Error(`Unsupported OpenCode ACP protocol ${initialized?.protocolVersion ?? 'unknown'}`)
      const params = { cwd: path.resolve(cwd || process.cwd()), mcpServers: [] }
      const state = sessionId ? await client.request('session/resume', { ...params, sessionId }, 30_000) : await client.request('session/new', params, 30_000)
      sessionId ||= state?.sessionId || null; if (!sessionId) throw new Error('OpenCode ACP did not return a session id')
      activeModel ||= state?.models?.currentModelId || null; mapper = new AcpEventMapper({ onEvent: emit, sessionId, model: activeModel, runtime: 'opencode' }); mapper.startSession({ sessionId, models: state?.models, modes: state?.modes, commands: [] })
      const checkNames = ['acp_initialize', 'session_lifecycle']
      profile = createCompatibilityProfile({ runtime: 'opencode', runtimeVersion: initialized?.agentInfo?.version || null, modelId: activeModel, role: admission.role, platform, observedAt: new Date().toISOString().slice(0, 10), checks: checkNames, capabilities: { streaming: true, cancellation: true, resume: initialized?.agentCapabilities?.sessionCapabilities?.resume != null, images: initialized?.agentCapabilities?.promptCapabilities?.image === true }, available: true })
      emit({ kind: 'capabilities', runtime: 'opencode', protocol: 'acp', protocolVersion: initialized.protocolVersion, capabilities: initialized.agentCapabilities || {}, models: [], provider: 'OpenCode local configuration (unverified)', profile: projectCompatibilityProfile(profile), flow: false })
      started = true
    })().catch((error) => { crashed = true; client?.end(); emit({ kind: 'error', message: `OpenCode ACP startup failed: ${error?.message || error}${stderrTail ? `: ${stderrTail.slice(-240)}` : ''}`, recoverable: true }); throw error }).finally(() => { booting = null })
    return booting
  }
  async function onRequest(method, params, requestId) {
    if (method !== 'session/request_permission') throw Object.assign(new Error(`Unsupported ACP client method: ${method}`), { code: -32601 })
    let decision = 'deny'; try { decision = await requestPermission?.({ id: `opencode-perm:${requestId}`, toolName: String(params?.toolCall?.title || 'OpenCode tool'), input: params?.toolCall?.rawInput || {}, risk: 'high' }) } catch { /* fail closed */ }
    return { outcome: opencodePermissionOutcome(decision, params?.options || []) }
  }
  function onNotification(method, params) { if (method === 'session/update') mapper?.push(params) }
  function onStderr(text) { stderrTail = (stderrTail + String(text)).slice(-2000) }
  function onClose(error) { if (ended || crashed) return; crashed = true; active = false; emit({ kind: 'error', message: `OpenCode ACP closed unexpectedly: ${error?.message || error}`, recoverable: true }) }
  if (!lazy) queueMicrotask(() => { void boot().catch(() => {}) })
  return {
    get sessionId() { return sessionId }, get turnActive() { return active }, get started() { return started }, get canSteer() { return false }, get profile() { return profile },
    sendTurn(text, options = {}) { if (ended || active) return false; active = true; const prompt = [{ type: 'text', text: String(text) }]; for (const imagePath of (Array.isArray(options.images) ? options.images : [])) { try { prompt.push(imageBlock(imagePath)) } catch { /* unreadable host attachment stays out of ACP payload */ } } void boot().then(() => client.request('session/prompt', { sessionId, prompt, messageId: randomUUID() }, 0)).then((result) => mapper.finishTurn({ stopReason: result?.stopReason, usage: result?.usage })).catch((error) => { active = false; emit({ kind: 'error', message: `OpenCode turn failed: ${error?.message || error}`, recoverable: true }) }).finally(() => { active = false }); return true },
    async abort() { if (!active || !client?.alive || !sessionId) return; active = false; await client.notify('session/cancel', { sessionId }).catch((error) => { crashed = true; client?.end(); emit({ kind: 'error', message: `OpenCode cancellation delivery failed: ${error?.message || error}`, recoverable: true }) }); mapper?.finishTurn({ stopReason: 'cancelled' }) },
    // No model/mode catalog transaction was observed in the live 1.18.13 ACP
    // probe. Do not issue speculative set_model/set_mode calls or expose them.
    setModel() { return false },
    setMode() { return false }, clearContext() { return false }, warm() { void boot().catch(() => {}) }, end() { ended = true; active = false; if (sessionId && client?.alive) void client.request('session/close', { sessionId }, 1500).catch(() => {}).finally(() => client?.end()); else client?.end() },
  }
}
