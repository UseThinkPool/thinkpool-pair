// Tests for the Flow per-lane preview runtime.
// Run: node --test bridge/preview-runner.test.js
// Spec: docs/specs/2026-06-29-thinkpool-flow.md (Step 3).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'

import { startPreview, stopAllPreviews, previews } from './preview-runner.mjs'

// A temp worktree-ish dir with a self-contained index.html + a stylesheet.
function makeDir () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-preview-'))
  fs.writeFileSync(path.join(dir, 'index.html'), '<h1>ok</h1>')
  fs.writeFileSync(path.join(dir, 'style.css'), 'h1 { color: red }')
  return dir
}

// Can we open a TCP connection to host:port? Resolves true/false (no throw).
function portAccepts (host, port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port })
    const done = (ok) => {
      sock.destroy()
      resolve(ok)
    }
    sock.once('connect', () => done(true))
    sock.once('error', () => done(false))
    sock.setTimeout(1000, () => done(false))
  })
}

test('serves index.html at root with 200 + text/html', async () => {
  const dir = makeDir()
  const { url, stop } = await startPreview({ dir })
  try {
    const res = await fetch(url)
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type'), /text\/html/)
    assert.match(await res.text(), /ok/)
    assert.equal(res.headers.get('access-control-allow-origin'), '*')
  } finally {
    await stop()
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('serves a css asset with 200 + text/css', async () => {
  const dir = makeDir()
  const { url, stop } = await startPreview({ dir })
  try {
    const res = await fetch(new URL('/style.css', url))
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type'), /text\/css/)
    assert.match(await res.text(), /color: red/)
  } finally {
    await stop()
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('host-only Design source maps are never served to preview pages', async () => {
  const dir = makeDir()
  const privateDir = path.join(dir, '.thinkpool-design')
  fs.mkdirSync(privateDir)
  fs.writeFileSync(path.join(privateDir, 'source-map.json'), '{"private":true}')
  const { url, stop } = await startPreview({ dir })
  try {
    for (const requestPath of [
      '/.thinkpool-design/source-map.json',
      '/public/../.thinkpool-design/source-map.json',
      '/%2ethinkpool-design/source-map.json',
    ]) {
      const res = await fetch(new URL(requestPath, url))
      assert.equal(res.status, 404)
      assert.doesNotMatch(await res.text(), /private/)
    }
  } finally {
    await stop()
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('path traversal is contained (403 or stays inside dir)', async () => {
  const dir = makeDir()
  const { url, stop } = await startPreview({ dir })
  try {
    // Raw + encoded traversal attempts must never leak /etc/passwd.
    for (const p of ['/../../../../etc/passwd', '/%2e%2e/%2e%2e/etc/passwd']) {
      const res = await fetch(new URL(p, url))
      const body = await res.text()
      // Either rejected (403) or safely contained (resolved under dir → index fallback).
      assert.ok(res.status === 403 || body.includes('ok'), `leaked for ${p}: ${body.slice(0, 80)}`)
      assert.ok(!body.includes('root:'), `passwd contents leaked for ${p}`)
    }
  } finally {
    await stop()
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('unknown path falls back to index.html (SPA-friendly)', async () => {
  const dir = makeDir()
  const { url, stop } = await startPreview({ dir })
  try {
    const res = await fetch(new URL('/nonexistent/deep/route', url))
    assert.equal(res.status, 200)
    assert.match(await res.text(), /ok/)
  } finally {
    await stop()
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test('stop() closes the server — port stops accepting connections', async () => {
  const dir = makeDir()
  const { port, stop } = await startPreview({ dir, host: '127.0.0.1' })
  assert.equal(await portAccepts('127.0.0.1', port), true)
  await stop()
  assert.equal(await portAccepts('127.0.0.1', port), false)
  await stop() // idempotent — second call must not throw
  await fsp.rm(dir, { recursive: true, force: true })
})

test('registry + stopAllPreviews sweep registered previews', async () => {
  const dir = makeDir()
  const { port } = await startPreview({ dir, id: 'lane-1' })
  assert.ok(previews.has('lane-1'))
  await stopAllPreviews()
  assert.equal(previews.size, 0)
  assert.equal(await portAccepts('127.0.0.1', port), false)
  await fsp.rm(dir, { recursive: true, force: true })
})

test('stop releases idle preconnect and unfinished request sockets, including concurrent stops', async () => {
  const dir = makeDir()
  const { port, stop } = await startPreview({ dir, id: 'held-preview' })
  const sockets = [net.connect(port, '127.0.0.1'), net.connect(port, '127.0.0.1')]
  for (const socket of sockets) socket.on('error', () => {}) // reset is expected during forced teardown
  await Promise.all(sockets.map(socket => new Promise(resolve => socket.once('connect', resolve))))
  await new Promise(resolve => setImmediate(resolve))
  sockets[1].write('GET / HTTP/1.1\r\nHost: localhost\r\n')
  let timer
  try {
    const closed = await Promise.race([
      Promise.all([stop(), stop()]).then(() => true),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), 500) }),
    ])
    assert.equal(closed, true, 'preview_stop must settle while browser preconnect sockets are still open')
    assert.equal(previews.has('held-preview'), false)
    assert.equal(await portAccepts('127.0.0.1', port), false)
  } finally {
    clearTimeout(timer)
    for (const socket of sockets) socket.destroy()
    await stop()
    await fsp.rm(dir, { recursive: true, force: true })
  }
})
