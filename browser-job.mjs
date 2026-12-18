// One managed browser job per host, shared by all room processes and test runners.
// An exclusive loopback listener is an OS-owned lease: crashes release it without
// stale lock files or stealing an active job. It accepts no commands or data.
import net from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'

export const BROWSER_JOB_PORT = 47683

export async function acquireBrowserJob({ port = BROWSER_JOB_PORT, timeoutMs = 120_000, signal } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid browser job port.')
  const deadline = Date.now() + timeoutMs
  for (;;) {
    signal?.throwIfAborted()
    const server = net.createServer((socket) => socket.destroy())
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen({ host: '127.0.0.1', port, exclusive: true }, resolve)
      })
    } catch (error) {
      server.close()
      if (error.code !== 'EADDRINUSE') throw error
      if (Date.now() >= deadline) throw new Error('Browser job queue timed out. Another job still holds this host’s browser slot.')
      await delay(Math.min(50, Math.max(1, deadline - Date.now())), undefined, { signal })
      continue
    }
    let released = false
    const release = async () => {
      if (released) return
      released = true
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    }
    if (signal?.aborted) { await release(); signal.throwIfAborted() }
    return release
  }
}

export async function withBrowserJob(fn, options) {
  const release = await acquireBrowserJob(options)
  try { return await fn() } finally { await release() }
}
