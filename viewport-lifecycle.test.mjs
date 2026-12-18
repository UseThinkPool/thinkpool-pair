import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { CdpBrowser, DEFAULT_VIEWPORTS } from './viewport.mjs'

function harness(options = {}) {
  const commands = []
  const children = []
  let sequence = 0
  let failMethod = null
  const browser = new CdpBrowser({
    executable: '/fake/chrome',
    timeoutMs: 100,
    idleTimeoutMs: 30,
    acquireJob: async () => async () => {},
    spawnImpl: () => {
      const child = new EventEmitter()
      child.stdio = [null, null, new PassThrough(), new PassThrough(), new PassThrough()]
      child.stderr = child.stdio[2]
      child.exitCode = null
      child.kill = () => {
        child.exitCode = 0
        child.emit('exit', 0)
      }
      let incoming = ''
      const reply = (message) => child.stdio[4].write(JSON.stringify(message) + '\0')
      child.stdio[3].on('data', (chunk) => {
        incoming += chunk.toString()
        while (incoming.includes('\0')) {
          const end = incoming.indexOf('\0')
          const request = JSON.parse(incoming.slice(0, end))
          incoming = incoming.slice(end + 1)
          commands.push(request)
          if (request.method === failMethod) {
            failMethod = null
            reply({ id: request.id, error: { message: 'injected setup failure' } })
            continue
          }
          const result = request.method === 'Target.createBrowserContext' ? { browserContextId: 'context-' + ++sequence }
            : request.method === 'Target.createTarget' ? { targetId: 'target-' + ++sequence }
              : request.method === 'Target.attachToTarget' ? { sessionId: 'session-' + ++sequence }
                : request.method === 'Browser.getVersion' ? { product: 'Chrome/152.0.0.0' } : {}
          reply({ id: request.id, result })
          if (request.method === 'Page.navigate') reply({ method: 'Page.loadEventFired', sessionId: request.sessionId, params: {} })
        }
      })
      children.push(child)
      return child
    },
    ...options,
  })
  return { browser, commands, children, fail: (method) => { failMethod = method } }
}

const job = (browser, fn = async () => 'ok', viewport = DEFAULT_VIEWPORTS.mobile) =>
  browser.withPage({ url: 'http://127.0.0.1:4000/', viewport, waitMs: 0 }, fn)

test('idle shutdown waits for active and queued jobs, reuses the browser, then restarts', async () => {
  const x = harness()
  try {
    await job(x.browser)
    assert.equal(x.children.length, 1)
    let finish
    let started
    const entered = new Promise((resolve) => { started = resolve })
    const active = job(x.browser, () => { started(); return new Promise((resolve) => { finish = resolve }) })
    await entered
    await delay(65)
    assert.equal(x.children[0].exitCode, null, 'idle timeout cannot kill an active capture')
    assert.equal(x.children.length, 1, 'warm jobs reuse the same browser')
    finish('done')
    await active
    await delay(65)
    assert.equal(x.children[0].exitCode, 0, 'unused browser exits after its idle deadline')
    await job(x.browser)
    assert.equal(x.children.length, 2, 'a later job starts a new browser')
  } finally { await x.browser.close() }
})

test('every job receives a fresh browser context and disposes it even when setup or work fails', async () => {
  const x = harness()
  try {
    await job(x.browser)
    await assert.rejects(job(x.browser, async () => { throw new Error('capture failed') }), /capture failed/)
    x.fail('Target.attachToTarget')
    await assert.rejects(job(x.browser), /injected setup failure/)
    x.fail('Page.navigate')
    await assert.rejects(job(x.browser), /injected setup failure/)
    await job(x.browser)
    const created = x.commands.filter((c) => c.method === 'Target.createBrowserContext')
    const targets = x.commands.filter((c) => c.method === 'Target.createTarget')
    const disposed = x.commands.filter((c) => c.method === 'Target.disposeBrowserContext')
    assert.equal(created.length, 5)
    assert.equal(new Set(targets.map((c) => c.params.browserContextId)).size, 5)
    assert.deepEqual(disposed.map((c) => c.params.browserContextId), targets.map((c) => c.params.browserContextId))
  } finally { await x.browser.close() }
})

test('a queued job prevents the idle timer from racing its admission', async () => {
  let admit = async () => async () => {}
  const x = harness({ acquireJob: () => admit() })
  try {
    await job(x.browser)
    let resume
    admit = () => new Promise((resolve) => { resume = () => resolve(async () => {}) })
    const queued = job(x.browser)
    await delay(65)
    assert.equal(x.children[0].exitCode, null)
    resume()
    await queued
    assert.equal(x.children.length, 1)
  } finally { await x.browser.close() }
})

test('failed context disposal closes the browser before a later job restarts', async () => {
  const x = harness()
  try {
    x.fail('Target.disposeBrowserContext')
    await job(x.browser)
    assert.equal(x.children[0].exitCode, 0)
    await job(x.browser)
    assert.equal(x.children.length, 2)
  } finally { await x.browser.close() }
})

test('mobile jobs enable mobile layout, touch, and a mobile Chromium user agent; desktop stays desktop', async () => {
  const x = harness()
  try {
    await job(x.browser)
    await job(x.browser, undefined, DEFAULT_VIEWPORTS.desktop)
    const metrics = x.commands.filter((c) => c.method === 'Emulation.setDeviceMetricsOverride')
    assert.deepEqual(metrics.map((c) => [c.params.width, c.params.height, c.params.mobile]), [[390, 844, true], [1440, 900, false]])
    assert.deepEqual(x.commands.filter((c) => c.method === 'Emulation.setTouchEmulationEnabled').map((c) => c.params.enabled), [true, false])
    assert.match(x.commands.find((c) => c.method === 'Emulation.setUserAgentOverride')?.params.userAgent || '', /Chrome\/152.*Mobile/)
  } finally { await x.browser.close() }
})

test('a crashed browser is discarded and the next job can restart', async () => {
  const x = harness()
  try {
    await job(x.browser)
    x.children[0].kill()
    await job(x.browser)
    assert.equal(x.children.length, 2)
  } finally { await x.browser.close() }
})
