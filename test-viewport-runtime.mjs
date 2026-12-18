#!/usr/bin/env node
// Real Chrome proof for the production 60-second idle deadline. This is opt-in
// release tooling; the ordinary suite exercises deadlines with a shorter clock.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { execFileSync } from 'node:child_process'
import { CdpBrowser, DEFAULT_VIEWPORTS, BROWSER_IDLE_TIMEOUT_MS } from './viewport.mjs'

const server = createServer((_req, res) => {
  res.setHeader('Content-Type', 'text/html')
  res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Viewport runtime proof</title><style>body{font:20px system-ui;margin:24px}button{padding:20px}</style><h1>Viewport runtime proof</h1><button onclick="this.textContent=\'Tapped\'">Tap here</button>')
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const url = 'http://127.0.0.1:' + server.address().port
const browser = new CdpBrowser()
const evaluate = async (pipe, sessionId, expression) => {
  const result = await pipe.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId)
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text)
  return result.result.value
}
function residentMiB(pid) {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8' }).trim().split('\n').map((row) => row.trim().split(/\s+/).map(Number))
  const owned = new Set([pid])
  for (;;) {
    const count = owned.size
    for (const [child, parent] of rows) if (owned.has(parent)) owned.add(child)
    if (count === owned.size) break
  }
  return Math.round(rows.filter(([child]) => owned.has(child)).reduce((sum, row) => sum + row[2], 0) / 1024)
}
try {
  for (const [name, viewport] of Object.entries(DEFAULT_VIEWPORTS)) {
    await browser.withPage({ url, viewport, waitMs: 0 }, async ({ pipe, sessionId }) => {
      const state = await evaluate(pipe, sessionId, `(() => {
        const r = document.querySelector('button').getBoundingClientRect();
        return { width: innerWidth, height: innerHeight, touch: navigator.maxTouchPoints,
          coarse: matchMedia('(pointer: coarse)').matches, mobile: navigator.userAgentData?.mobile,
          storage: localStorage.getItem('prior-job'), cookie: document.cookie, x: r.x + 10, y: r.y + 10 };
      })()`)
      assert.equal(state.width, viewport.width)
      assert.equal(state.height, viewport.height)
      assert.equal(state.touch > 0, name === 'mobile')
      assert.equal(state.coarse, name === 'mobile')
      assert.equal(state.mobile, name === 'mobile')
      assert.equal(state.storage, null)
      assert.equal(state.cookie, '')
      await evaluate(pipe, sessionId, 'localStorage.setItem("prior-job", "must-not-leak"); document.cookie="previous=job; SameSite=Lax"; true')
      if (name === 'mobile') {
        await pipe.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: state.x, y: state.y }] }, sessionId)
        await pipe.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }, sessionId)
        assert.equal(await evaluate(pipe, sessionId, 'document.querySelector("button").textContent'), 'Tapped')
      }
      console.log(JSON.stringify({ viewport: name, width: state.width, height: state.height, touch: state.touch, isolation: 'passed', interaction: name === 'mobile' ? 'tap passed' : 'desktop passed' }))
    })
    assert.deepEqual((await browser.pipe.send('Target.getBrowserContexts')).browserContextIds, [])
  }
  const first = browser.child
  const warmMiB = residentMiB(first.pid)
  console.log(JSON.stringify({ idleDeadlineMs: BROWSER_IDLE_TIMEOUT_MS, browserPid: first.pid, warmResidentMiB: warmMiB, waitingForIdleShutdown: true }))
  await delay(BROWSER_IDLE_TIMEOUT_MS + 2000)
  assert.equal(browser.child, null)
  assert.ok(first.exitCode != null || first.signalCode != null, 'the real browser process must exit')
  const remainingMiB = residentMiB(first.pid)
  assert.equal(remainingMiB, 0)
  await browser.withPage({ url, viewport: DEFAULT_VIEWPORTS.mobile, waitMs: 0 }, async () => {})
  assert.notEqual(browser.child.pid, first.pid)
  console.log(JSON.stringify({ idleShutdown: 'passed', oldBrowserResidentMiB: remainingMiB, restart: 'passed', newBrowserPid: browser.child.pid }))
} finally {
  await browser.close()
  await new Promise((resolve) => server.close(resolve))
}
