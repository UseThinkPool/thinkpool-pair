import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { acquireBrowserJob, withBrowserJob } from './browser-job.mjs'

async function freePort() {
  const server = net.createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}

test('independent callers queue for one host slot and release it after exceptions', async () => {
  const port = await freePort()
  let active = 0
  let peak = 0
  await Promise.all(Array.from({ length: 4 }, (_, i) => withBrowserJob(async () => {
    active++
    peak = Math.max(active, peak)
    await delay(15)
    active--
    if (i === 1) throw new Error('job failed')
  }, { port }).catch((error) => assert.match(error.message, /job failed/))))
  assert.equal(peak, 1)
  const release = await acquireBrowserJob({ port, timeoutMs: 0 })
  await release()
  await release()
})

test('timeout and cancellation never steal an active slot', async () => {
  const port = await freePort()
  const release = await acquireBrowserJob({ port })
  try {
    await assert.rejects(acquireBrowserJob({ port, timeoutMs: 20 }), /queue timed out/)
    const controller = new AbortController()
    const pending = acquireBrowserJob({ port, signal: controller.signal })
    controller.abort()
    await assert.rejects(pending, /abort/i)
    await assert.rejects(acquireBrowserJob({ port, timeoutMs: 0 }), /queue timed out/)
  } finally { await release() }
})

test('separate processes share the same slot and a killed owner releases it automatically', async () => {
  const port = await freePort()
  const source = `import { acquireBrowserJob } from ${JSON.stringify(new URL('./browser-job.mjs', import.meta.url).href)};
    await acquireBrowserJob({ port: ${port} }); process.send('held');`
  const child = spawn(process.execPath, ['--input-type=module', '--eval', source], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
  try {
    const [message] = await once(child, 'message')
    assert.equal(message, 'held')
    let acquired = false
    const pending = acquireBrowserJob({ port, timeoutMs: 2000 }).then((release) => { acquired = true; return release })
    await delay(80)
    assert.equal(acquired, false, 'other process must wait while the owner is alive')
    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await exited
    const release = await pending
    assert.equal(acquired, true)
    await release()
  } finally {
    if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL')
  }
})
