// codex-app-server.mjs — defensive JSONL/JSON-RPC transport for Codex App Server.
//
// App Server is still experimental. A minimum version protects methods that did
// not exist in older releases; newer versions are admitted and capability-tested
// by initialize/thread startup. TP_CODEX_APP_SERVER=0 remains the kill switch,
// and `codex exec --json` remains the safe fallback when startup is incompatible.
import { execFileSync, spawn } from 'node:child_process'
import readline from 'node:readline'
import { codexCatastrophicHookCliArgs } from './catastrophic-command-guard.mjs'
import { retryCodexSpawnAfterHostHeal } from './codex-host-heal.mjs'

export const CODEX_APP_SERVER_ENV = 'TP_CODEX_APP_SERVER'
export const MIN_CODEX_APP_SERVER_VERSION = Object.freeze([0, 144, 1])

const parseVersion = (raw) => {
  const m = String(raw || '').match(/(?:codex-cli\s+)?(\d+)\.(\d+)\.(\d+)/i)
  return m ? m.slice(1, 4).map(Number) : null
}

const atLeast = (actual, minimum) => {
  for (let i = 0; i < 3; i++) {
    if (actual[i] > minimum[i]) return true
    if (actual[i] < minimum[i]) return false
  }
  return true
}

const transportError = (message, delivery = 'unknown') => {
  const error = message instanceof Error ? message : new Error(String(message || 'Codex App Server transport failed'))
  error.delivery = delivery
  return error
}

export function codexAppServerGate({ env = process.env, execFile = execFileSync } = {}) {
  const setting = String(env?.[CODEX_APP_SERVER_ENV] || '').trim().toLowerCase()
  if (['0', 'false', 'off'].includes(setting)) {
    return { enabled: false, reason: `${CODEX_APP_SERVER_ENV} disables App Server`, version: null }
  }
  if (setting && !['1', 'true', 'on'].includes(setting)) {
    return { enabled: false, reason: `${CODEX_APP_SERVER_ENV} has an invalid value`, version: null }
  }
  try {
    const raw = execFile('codex', ['--version'], { encoding: 'utf8', env })
    const parsed = parseVersion(raw)
    if (!parsed) return { enabled: false, reason: `unrecognized Codex version: ${String(raw).trim()}`, version: null }
    const version = parsed.join('.')
    if (!atLeast(parsed, MIN_CODEX_APP_SERVER_VERSION)) {
      return { enabled: false, reason: `Codex ${version} is older than ${MIN_CODEX_APP_SERVER_VERSION.join('.')}`, version }
    }
    return { enabled: true, reason: null, version }
  } catch (error) {
    return { enabled: false, reason: `could not read Codex version: ${error?.message || error}`, version: null }
  }
}

// Some room tools wait for a person to answer a card. Codex's own limit is about a minute.
export const CODEX_ROOM_TOOL_TIMEOUT_SEC = 3600

export function buildCodexAppServerArgs({ providerConfig, mcpUrl, writableDirs = [], serviceTier } = {}) {
  const args = [...codexCatastrophicHookCliArgs(), 'app-server', '--stdio']
  if (providerConfig) args.push('-c', providerConfig)
  if (serviceTier) {
    args.push('-c', `service_tier=${JSON.stringify(serviceTier)}`)
    if (serviceTier === 'fast') args.push('-c', 'features.fast_mode=true')
  }
  if (mcpUrl) {
    args.push('-c', `mcp_servers.thinkpool.url=${JSON.stringify(mcpUrl)}`)
    // The room prompt promises spawn/read/close_terminal as native room tools.
    // Fail startup instead of silently running a tool-less Codex turn when the
    // private loopback MCP handshake is unavailable. Existing MCP approval
    // policy still owns the room permission card for each call.
    args.push('-c', 'mcp_servers.thinkpool.required=true')
    args.push('-c', `mcp_servers.thinkpool.tool_timeout_sec=${CODEX_ROOM_TOOL_TIMEOUT_SEC}`)
  }
  if (writableDirs.length) args.push('-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(writableDirs)}`)
  return args
}

const rpcError = (message, code = -32000) => ({ code, message: String(message || 'App Server request failed') })
const turnInput = (text, images = []) => [
  { type: 'text', text: String(text ?? '') },
  ...images.filter(Boolean).map((imagePath) => ({ type: 'localImage', path: String(imagePath) })),
]

/**
 * Minimal App Server client. It deliberately accepts unknown notifications and
 * fields: protocol additions must not take down an otherwise usable lane.
 */
export class CodexAppServerClient {
  constructor({ cwd, env, args = ['app-server', '--stdio'], spawnImpl = spawn, onNotification, onServerRequest, onClose, initializeTimeoutMs = 3000, threadTimeoutMs = 5000, turnStartTimeoutMs = 5000, controlTimeoutMs = 5000, codexHost = {} } = {}) {
    this.cwd = cwd
    this.env = env
    this.args = args
    this.spawnImpl = spawnImpl
    this.onNotification = onNotification
    this.onServerRequest = onServerRequest
    this.onClose = onClose
    this.codexHost = codexHost
    this.initializeTimeoutMs = initializeTimeoutMs
    this.threadTimeoutMs = threadTimeoutMs
    this.turnStartTimeoutMs = turnStartTimeoutMs
    this.controlTimeoutMs = controlTimeoutMs
    this.child = null
    this.nextId = 1
    this.pending = new Map()
    this.turnWaiters = new Map()
    this.completedTurns = new Map()
    this.mcpStartup = new Map()
    this.mcpWaiters = new Map()
    this.closedError = null
    this.stderrTail = ''
    this.starting = false
  }

  get alive() { return !!this.child && !this.closedError }

  async start() {
    if (this.child) return
    this.starting = true
    try {
      await retryCodexSpawnAfterHostHeal(async () => {
        this.closedError = null
        this.stderrTail = ''
        const child = this.spawnImpl('codex', this.args, { cwd: this.cwd, env: this.env, stdio: ['pipe', 'pipe', 'pipe'] })
        this.child = child
        const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
        rl.on('line', (line) => this._onLine(line))
        child.stderr?.on?.('data', (chunk) => {
          if (this.child !== child) return
          this.stderrTail += String(chunk)
          if (this.stderrTail.length > 1200) this.stderrTail = this.stderrTail.slice(-1200)
        })
        child.stdin?.on?.('error', (error) => this._close(error, child))
        child.on('error', (error) => this._close(error, child))
        child.on('close', (code) => this._close(new Error(`codex app-server exited ${code ?? 'unknown'}${this.stderrTail ? `: ${this.stderrTail.trim().slice(-300)}` : ''}`), child))

        try {
          await this.request('initialize', {
            clientInfo: { name: 'thinkpool-pair', title: 'thinkpool Code', version: '1' },
            capabilities: { experimentalApi: true },
          }, this.initializeTimeoutMs)
          this.notify('initialized')
        } catch (error) {
          if (this.child === child) {
            try { child.kill('SIGTERM') } catch { /* noop */ }
            this._close(error, child)
          }
          throw error
        }
      }, this.codexHost)
    } finally {
      this.starting = false
    }
  }

  _write(message) {
    if (!this.child?.stdin || this.closedError) throw this.closedError || new Error('codex app-server is not running')
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  request(method, params = {}, timeoutMs = 0) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      let timer = null
      if (timeoutMs > 0) timer = setTimeout(() => {
        this.pending.delete(id)
        reject(transportError(`${method} timed out after ${timeoutMs}ms`, 'unknown'))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, method })
      try { this._write({ id, method, params }) }
      catch (error) {
        this.pending.delete(id)
        if (timer) clearTimeout(timer)
        reject(transportError(error, 'not_sent'))
      }
    })
  }

  notify(method, params) {
    this._write(params === undefined ? { method } : { method, params })
  }

  respond(id, result) { this._write({ id, result }) }
  respondError(id, error) { this._write({ id, error: rpcError(error?.message || error) }) }

  _onLine(line) {
    if (!String(line).trim()) return
    let message
    try { message = JSON.parse(line) } catch { return }
    if (message.id != null && ('result' in message || 'error' in message) && !message.method) {
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      if (pending.timer) clearTimeout(pending.timer)
      if (message.error) {
        const error = transportError(message.error.message || `${pending.method} failed`, 'rejected')
        error.code = message.error.code
        error.data = message.error.data
        pending.reject(error)
      }
      else pending.resolve(message.result)
      return
    }
    if (message.id != null && message.method) {
      Promise.resolve().then(() => {
        if (!this.onServerRequest) throw new Error(`Unsupported Codex App Server request: ${message.method}`)
        return this.onServerRequest(message.method, message.params || {}, message.id)
      })
        .then((result) => { try { this.respond(message.id, result ?? {}) } catch { /* peer closed */ } })
        .catch((error) => { try { this.respondError(message.id, error) } catch { /* peer closed */ } })
      return
    }
    if (!message.method) return
    if (message.method === 'turn/completed') {
      const turn = message.params?.turn
      const turnId = turn?.id
      if (turnId) {
        const waiter = this.turnWaiters.get(turnId)
        if (waiter) { this.turnWaiters.delete(turnId); waiter.resolve(message.params) }
        else {
          this.completedTurns.set(turnId, message.params)
          while (this.completedTurns.size > 32) this.completedTurns.delete(this.completedTurns.keys().next().value)
        }
      }
    }
    if (message.method === 'mcpServer/startupStatus/updated') {
      const params = message.params || {}
      const threadId = String(params.threadId || '')
      const name = String(params.name || '')
      if (threadId && name) {
        const key = `${threadId}\0${name}`
        this.mcpStartup.set(key, params)
        const waiter = this.mcpWaiters.get(key)
        if (waiter && params.status === 'ready') {
          this.mcpWaiters.delete(key)
          if (waiter.timer) clearTimeout(waiter.timer)
          waiter.resolve(params)
        } else if (waiter && (params.status === 'failed' || params.error || params.failureReason)) {
          this.mcpWaiters.delete(key)
          if (waiter.timer) clearTimeout(waiter.timer)
          waiter.reject(new Error(`Codex MCP server ${name} failed to start: ${params.error || params.failureReason || params.status}`))
        }
      }
    }
    try { this.onNotification?.(message.method, message.params || {}) } catch { /* consumer isolation */ }
  }

  _close(error, sourceChild = null) {
    if (sourceChild && this.child && sourceChild !== this.child) return
    if (this.closedError) return
    this.closedError = transportError(error instanceof Error ? error : String(error || 'codex app-server closed'), 'unknown')
    this.child = null
    for (const { reject, timer } of this.pending.values()) { if (timer) clearTimeout(timer); reject(this.closedError) }
    this.pending.clear()
    for (const { reject } of this.turnWaiters.values()) reject(this.closedError)
    this.turnWaiters.clear()
    this.completedTurns.clear()
    for (const { reject, timer } of this.mcpWaiters.values()) {
      if (timer) clearTimeout(timer)
      reject(this.closedError)
    }
    this.mcpWaiters.clear()
    this.mcpStartup.clear()
    if (!this.starting) {
      try { this.onClose?.(this.closedError) } catch { /* consumer isolation */ }
    }
  }

  async startThread({ threadId, cwd, model, serviceTier, sandbox, approvalPolicy, config } = {}) {
    const params = { cwd, model, ...(serviceTier ? { serviceTier } : {}), sandbox, approvalPolicy, ...(config ? { config } : {}) }
    const result = threadId
      ? await this.request('thread/resume', { ...params, threadId }, this.threadTimeoutMs)
      : await this.request('thread/start', params, this.threadTimeoutMs)
    const id = result?.thread?.id || result?.threadId || threadId
    if (!id) throw new Error('Codex App Server did not return a thread id')
    return id
  }

  waitForMcpServer({ threadId, name, timeoutMs = this.threadTimeoutMs } = {}) {
    const safeThreadId = String(threadId || '')
    const safeName = String(name || '')
    if (!safeThreadId || !safeName) return Promise.reject(new Error('Codex MCP readiness needs a thread id and server name'))
    const key = `${safeThreadId}\0${safeName}`
    const current = this.mcpStartup.get(key)
    if (current?.status === 'ready') return Promise.resolve(current)
    if (current && (current.status === 'failed' || current.error || current.failureReason)) {
      return Promise.reject(new Error(`Codex MCP server ${safeName} failed to start: ${current.error || current.failureReason || current.status}`))
    }
    if (this.mcpWaiters.has(key)) return this.mcpWaiters.get(key).promise
    let timer = null
    let resolveWaiter
    let rejectWaiter
    const promise = new Promise((resolve, reject) => {
      resolveWaiter = resolve
      rejectWaiter = reject
      if (timeoutMs > 0) timer = setTimeout(() => {
        this.mcpWaiters.delete(key)
        reject(new Error(`Codex MCP server ${safeName} did not become ready within ${timeoutMs}ms`))
      }, timeoutMs)
    })
    this.mcpWaiters.set(key, { promise, resolve: resolveWaiter, reject: rejectWaiter, timer })
    return promise
  }

  async startTurn({ threadId, input, images, model, serviceTier, effort, approvalPolicy, collaborationMode } = {}) {
    const result = await this.request('turn/start', {
      threadId,
      input: turnInput(input, images),
      ...(model ? { model } : {}),
      ...(serviceTier ? { serviceTier } : {}),
      ...(effort ? { effort } : {}),
      ...(approvalPolicy ? { approvalPolicy } : {}),
      ...(collaborationMode ? { collaborationMode } : {}),
    }, this.turnStartTimeoutMs)
    const turnId = result?.turn?.id || result?.turnId
    if (!turnId) throw new Error('Codex App Server did not return a turn id')
    return turnId
  }

  waitForTurn(turnId) {
    if (this.completedTurns.has(turnId)) {
      const result = this.completedTurns.get(turnId)
      this.completedTurns.delete(turnId)
      return Promise.resolve(result)
    }
    if (this.turnWaiters.has(turnId)) return Promise.reject(new Error(`Already waiting for Codex turn ${turnId}`))
    return new Promise((resolve, reject) => this.turnWaiters.set(turnId, { resolve, reject }))
  }

  async steer({ threadId, turnId, input, images } = {}) {
    return this.request('turn/steer', {
      threadId,
      expectedTurnId: turnId,
      input: turnInput(input, images),
    }, this.controlTimeoutMs)
  }

  interrupt({ threadId, turnId } = {}) {
    return this.request('turn/interrupt', { threadId, turnId }, this.controlTimeoutMs)
  }

  compact({ threadId } = {}) {
    return this.request('thread/compact/start', { threadId }, this.controlTimeoutMs)
  }

  accountUsage() {
    return this.request('account/usage/read', null, this.controlTimeoutMs)
  }

  accountRateLimits() {
    return this.request('account/rateLimits/read', null, this.controlTimeoutMs)
  }

  startReview({ threadId, target } = {}) {
    return this.request('review/start', {
      threadId,
      target: target || { type: 'uncommittedChanges' },
      delivery: 'inline',
    }, this.turnStartTimeoutMs)
  }

  end() {
    const child = this.child
    this._close(new Error('codex app-server ended'))
    if (child) { try { child.kill('SIGTERM') } catch { /* noop */ } }
  }
}

export function createCodexAppServer(options) { return new CodexAppServerClient(options) }
