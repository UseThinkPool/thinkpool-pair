// Runtime-neutral supervised ACP stdio client. Protocol framing, JSON-RPC,
// cancellation, typed client handlers, and schemas come from the official ACP
// SDK. thinkpool owns only subprocess supervision and its stricter stdout rule.
import { spawn } from 'node:child_process'
import { Readable, Transform, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'

const closedError = (value, fallback = 'ACP process closed') => value instanceof Error
  ? value
  : new Error(String(value || fallback))

function strictProtocolGate(onError) {
  let buffered = ''
  const validate = (line) => {
    if (!line.trim()) return
    let message
    try { message = JSON.parse(line) } catch { throw new Error('ACP stdout contained non-JSON protocol data') }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      throw new Error('ACP stdout contained invalid JSON-RPC protocol data')
    }
    const hasId = Object.prototype.hasOwnProperty.call(message, 'id')
    const hasMethod = typeof message.method === 'string' && message.method.length > 0
    const hasResult = Object.prototype.hasOwnProperty.call(message, 'result')
    const hasError = Object.prototype.hasOwnProperty.call(message, 'error')
    const isCall = hasMethod && !(hasResult || hasError)
    const isResponse = hasId && !hasMethod && hasResult !== hasError
    if (message.jsonrpc !== '2.0' || (!isCall && !isResponse)) {
      throw new Error('ACP stdout contained invalid JSON-RPC protocol data')
    }
  }
  const gate = new Transform({
    transform(chunk, _encoding, callback) {
      try {
        buffered += String(chunk)
        const lines = buffered.split('\n')
        buffered = lines.pop() || ''
        for (const line of lines) validate(line)
        callback(null, chunk)
      } catch (error) { callback(error) }
    },
    flush(callback) {
      try { validate(buffered); callback(null, buffered || undefined) }
      catch (error) { callback(error) }
    },
  })
  gate.on('error', onError)
  return gate
}

export class AcpClient {
  constructor({ command, args = ['acp'], cwd, env = process.env, spawnImpl = spawn, onNotification, onRequest, onStderr, onClose, timeoutMs = 10_000 } = {}) {
    this.command = command
    this.args = args
    this.cwd = cwd
    this.env = env
    this.spawnImpl = spawnImpl
    this.onNotification = onNotification
    this.onRequest = onRequest
    this.onStderr = onStderr
    this.onClose = onClose
    this.timeoutMs = timeoutMs
    this.child = null
    this.connection = null
    this.closedError = null
    this.stderrTail = ''
  }

  get alive() { return !!this.child && !!this.connection && !this.closedError }

  start() {
    if (this.child) return
    const child = this.spawnImpl(this.command, this.args, { cwd: this.cwd, env: this.env, stdio: ['pipe', 'pipe', 'pipe'] })
    this.child = child
    child.stderr?.on?.('data', (chunk) => {
      const text = String(chunk)
      this.stderrTail = (this.stderrTail + text).slice(-2000)
      try { this.onStderr?.(text) } catch { /* consumer isolation */ }
    })

    const failProtocol = (error) => {
      const failure = closedError(error, 'ACP protocol stream failed')
      this.connection?.close(failure)
      this._close(failure)
      try { child.kill('SIGTERM') } catch { /* noop */ }
    }
    const protocolOutput = strictProtocolGate(failProtocol)
    child.stdout.pipe(protocolOutput)
    const stream = acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(protocolOutput))
    const app = acp.client({ name: 'thinkpool-pair' })
      .onRequest(acp.methods.client.session.requestPermission, ({ params, requestId }) => {
        if (!this.onRequest) throw Object.assign(new Error('Unsupported ACP client method: session/request_permission'), { code: -32601 })
        return this.onRequest(acp.methods.client.session.requestPermission, params, requestId)
      })
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        try { this.onNotification?.(acp.methods.client.session.update, params) } catch { /* consumer isolation */ }
      })
    this.connection = app.connect(stream)
    void this.connection.closed.then(() => {
      if (!this.closedError) this._close(closedError(this.connection?.signal?.reason))
    })

    child.stdin?.on?.('error', (error) => this._close(error))
    child.on('error', (error) => this._close(error))
    child.on('close', (code, signal) => this._close(new Error(`ACP process exited ${code ?? signal ?? 'unknown'}${this.stderrTail ? `: ${this.stderrTail.trim().slice(-300)}` : ''}`)))
  }

  request(method, params = {}, timeoutMs = this.timeoutMs) {
    if (!this.connection || this.closedError) return Promise.reject(this.closedError || new Error('ACP process is not running'))
    const controller = new AbortController()
    const request = this.connection.agent.request(method, params, { cancellationSignal: controller.signal })
    if (!(timeoutMs > 0)) return request
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        controller.abort(new Error(`${method} timed out after ${timeoutMs}ms`))
        reject(new Error(`${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()
      request.then(resolve, reject).finally(() => clearTimeout(timer))
    })
  }

  notify(method, params) {
    if (!this.connection || this.closedError) return Promise.reject(this.closedError || new Error('ACP process is not running'))
    return this.connection.agent.notify(method, params)
  }

  _close(error) {
    if (this.closedError) return
    this.closedError = closedError(error)
    this.child = null
    this.connection?.close(this.closedError)
    try { this.onClose?.(this.closedError) } catch { /* consumer isolation */ }
  }

  end() {
    const child = this.child
    this._close(new Error('ACP client ended'))
    if (child) { try { child.kill('SIGTERM') } catch { /* noop */ } }
  }
}
