// Expose one bridge-owned, in-process MCP server to a Codex CLI child.
// Claude's Agent SDK consumes createSdkMcpServer() directly; Codex is a
// separate process and needs a transport. This private loopback endpoint keeps
// the handlers in the bridge, preserving the same room registry and gates.
import http from 'node:http'
import { randomUUID } from 'node:crypto'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'

export function withMcpSessionFactory(createSessionServer) {
  if (typeof createSessionServer !== 'function') throw new TypeError('MCP session factory must be a function')
  return Object.assign(createSessionServer(), { createSessionServer })
}

export async function startCodexMcpHttp({ sdkServer, host = '127.0.0.1' } = {}) {
  const createSessionServer = sdkServer?.createSessionServer
  const initialInstance = sdkServer?.instance
  if (!initialInstance?.connect || typeof createSessionServer !== 'function') {
    throw new TypeError('Codex MCP requires an SDK MCP server and createSessionServer factory')
  }

  const secretPath = `/mcp/${randomUUID()}`
  // Stateful sessions are required: this SDK's stateless transport rejects the
  // `notifications/initialized` POST sent by every MCP client. A transport is
  // single-initialize, though, while Codex App Server -> exec fallback and Hermes
  // crash recovery both start a new client against the same lane endpoint.
  // Keep exactly one active child session per lane. A new initialize atomically
  // retires the old server+transport before receiving its own isolated instance.
  let active = null
  let toolListRequests = 0
  let handoffChain = Promise.resolve()

  const retireActive = () => {
    const current = active
    active = null
    if (!current) return Promise.resolve()
    // Detach first, then clean up in the background. In production an App
    // Server MCP transport remained stuck in close while its watchdog fallback
    // was already waiting to initialize `codex exec`; awaiting this cleanup
    // consumed the replacement client's entire 30-second handshake budget.
    return Promise.allSettled([
      current.instance.close(),
      current.transport.close(),
    ])
  }

  const beginSession = async () => {
    void retireActive()
    const next = createSessionServer()
    const instance = next?.instance
    if (!instance?.connect) throw new TypeError('Codex MCP session factory did not return an SDK MCP server instance')
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() })
    await instance.connect(transport)
    const receive = transport.onmessage
    transport.onmessage = (message, extra) => {
      if (message?.method === 'tools/list') toolListRequests++
      return receive?.(message, extra)
    }
    active = { instance, transport }
    return active
  }

  const serializeHandoff = (task) => {
    const run = handoffChain.then(task, task)
    handoffChain = run.catch(() => {})
    return run
  }

  const server = http.createServer(async (req, res) => {
    if (req.url !== secretPath) {
      res.writeHead(404).end('not found')
      return
    }
    try {
      const sessionId = req.headers['mcp-session-id']
      let target = active
      if (!sessionId) {
        if (req.method !== 'POST') {
          res.writeHead(400).end('missing session')
          return
        }
        // Serialize replacement initialize requests through their response
        // boundary. This removes the window where two simultaneous children
        // both observe no active session and orphan each other's transport.
        await serializeHandoff(async () => {
          target = await beginSession()
          await target.transport.handleRequest(req, res)
        })
        return
      } else if (!target?.transport?.sessionId || sessionId !== target.transport.sessionId) {
        res.writeHead(404).end('session not found')
        return
      }
      await target.transport.handleRequest(req, res)
    } catch {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    }
  })

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, host, resolve)
    })
  } catch (error) {
    await retireActive()
    throw error
  }
  const address = server.address()
  const url = `http://${host}:${address.port}${secretPath}`

  let closed = false
  return {
    url,
    // Lets a runtime that lists MCP tools late prove its client read them.
    get toolListRequests() { return toolListRequests },
    async handoff() {
      if (closed) return
      await serializeHandoff(async () => { void retireActive() })
    },
    async close() {
      if (closed) return
      closed = true
      const closing = retireActive()
      // A retired SDK server may itself be wedged. Closing the loopback listener
      // must not keep the bridge process alive indefinitely on shutdown.
      await Promise.allSettled([
        Promise.race([
          closing,
          new Promise((resolve) => {
            const timer = setTimeout(resolve, 1000)
            timer.unref?.()
          }),
        ]),
        new Promise((resolve) => server.close(resolve)),
      ])
    },
  }
}
