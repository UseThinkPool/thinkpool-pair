import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import {
  CODEX_HOST_RELINK_MESSAGE,
  CODEX_HOST_REPAIR_FAILED_PREFIX,
  retryCodexSpawnAfterHostHeal,
} from './codex-host-heal.mjs'
import { startCodexSession } from './codex-session.mjs'

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'thinkpool-codex-host-heal-'))
  const hostLinkPath = path.join(root, 'home', 'node_modules', '.bin', 'codex-code-mode-host')
  const bundleHostPath = path.join(root, 'Applications', 'ChatGPT.app', 'Contents', 'Resources', 'codex-code-mode-host')
  const logs = []
  return {
    root,
    hostLinkPath,
    bundleHostPath,
    logs,
    options: { hostLinkPath, bundleHostPath, log: (line) => logs.push(line) },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  }
}

test('healthy Codex host path is a no-op with no log spam', async () => {
  const f = fixture()
  try {
    fs.mkdirSync(path.dirname(f.hostLinkPath), { recursive: true })
    fs.writeFileSync(f.hostLinkPath, 'healthy')
    let attempts = 0
    const result = await retryCodexSpawnAfterHostHeal(async () => {
      attempts++
      return 'started'
    }, f.options)
    assert.equal(result, 'started')
    assert.equal(attempts, 1)
    assert.deepEqual(f.logs, [])
    assert.equal(fs.readFileSync(f.hostLinkPath, 'utf8'), 'healthy')
  } finally {
    f.cleanup()
  }
})

test('missing host link with app bundle present relinks, logs once, and retries once', async () => {
  const f = fixture()
  try {
    fs.mkdirSync(path.dirname(f.bundleHostPath), { recursive: true })
    fs.writeFileSync(f.bundleHostPath, 'host')
    let attempts = 0
    const result = await retryCodexSpawnAfterHostHeal(async () => {
      attempts++
      if (attempts === 1) throw new Error('spawn failed')
      return 'started'
    }, f.options)
    assert.equal(result, 'started')
    assert.equal(attempts, 2)
    assert.deepEqual(f.logs, [CODEX_HOST_RELINK_MESSAGE])
    assert.equal(fs.lstatSync(f.hostLinkPath).isSymbolicLink(), true)
    assert.equal(fs.readlinkSync(f.hostLinkPath), f.bundleHostPath)
  } finally {
    f.cleanup()
  }
})

test('missing host link and app bundle fail loudly with both paths and the repair command', async () => {
  const f = fixture()
  try {
    await assert.rejects(
      retryCodexSpawnAfterHostHeal(async () => { throw new Error('opaque spawn failure') }, f.options),
      (error) => {
        assert.equal(error.code, 'TP_CODEX_HOST_MISSING')
        assert.match(error.message, new RegExp(f.hostLinkPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
        assert.match(error.message, new RegExp(f.bundleHostPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
        assert.match(error.message, /ln -sfn/)
        return true
      },
    )
    assert.deepEqual(f.logs, [])
  } finally {
    f.cleanup()
  }
})

test('bundle absent with a home host entry leaves everything untouched', async () => {
  const f = fixture()
  try {
    fs.mkdirSync(path.dirname(f.hostLinkPath), { recursive: true })
    fs.writeFileSync(f.hostLinkPath, 'independent host')
    let attempts = 0
    const original = new Error('unrelated Codex failure')
    await assert.rejects(
      retryCodexSpawnAfterHostHeal(async () => {
        attempts++
        throw original
      }, f.options),
      (error) => error === original,
    )
    assert.equal(attempts, 1)
    assert.equal(fs.readFileSync(f.hostLinkPath, 'utf8'), 'independent host')
    assert.deepEqual(f.logs, [])
  } finally {
    f.cleanup()
  }
})

test('structured codex exec uses the repaired link and retries the failed launch once', async () => {
  const f = fixture()
  const events = []
  let attempts = 0
  let session
  try {
    fs.mkdirSync(path.dirname(f.bundleHostPath), { recursive: true })
    fs.writeFileSync(f.bundleHostPath, 'host')
    const spawnImpl = () => {
      attempts++
      const child = new EventEmitter()
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.kill = () => true
      queueMicrotask(() => {
        if (attempts === 1) {
          child.stderr.end('opaque host startup error')
          child.stdout.end()
          child.emit('close', 1)
          return
        }
        child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'host-heal-thread' })}\n`)
        child.stdout.write(`${JSON.stringify({ type: 'turn.completed' })}\n`)
        child.stdout.end()
        child.stderr.end()
        child.emit('close', 0)
      })
      return child
    }
    session = startCodexSession({
      cwd: process.cwd(),
      onEvent: (event) => events.push(event),
      appServerGate: () => ({ enabled: false, reason: 'test exec path' }),
      spawnImpl,
      codexHost: f.options,
    })
    assert.equal(session.sendTurn('test host repair'), true)
    const deadline = Date.now() + 1000
    while (!events.some((event) => event.kind === 'result')) {
      if (Date.now() > deadline) throw new Error('timed out waiting for retried Codex result')
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    assert.equal(attempts, 2)
    assert.equal(events.filter((event) => event.kind === 'note' && event.text === CODEX_HOST_RELINK_MESSAGE).length, 1)
    assert.equal(events.some((event) => event.kind === 'error'), false)
    assert.equal(fs.readlinkSync(f.hostLinkPath), f.bundleHostPath)
  } finally {
    session?.end()
    f.cleanup()
  }
})

test('a repair that cannot write the link (root-owned ~/node_modules/.bin) keeps the ORIGINAL launch error', async () => {
  const f = fixture()
  try {
    fs.mkdirSync(path.dirname(f.bundleHostPath), { recursive: true })
    fs.writeFileSync(f.bundleHostPath, 'host')
    const eacces = Object.assign(new Error("EACCES: permission denied, symlink '/Applications/ChatGPT.app/Contents/Resources/codex-code-mode-host' -> '/Users/max/node_modules/.bin/codex-code-mode-host.thinkpool-1-0'"), { code: 'EACCES' })
    const fsImpl = { ...fs, symlinkSync: () => { throw eacces } }
    let attempts = 0
    const launchError = new Error('Error: thread/resume failed: no rollout found for thread id stale-thread')
    await assert.rejects(retryCodexSpawnAfterHostHeal(async () => { attempts++; throw launchError }, { ...f.options, fsImpl }), (error) => error === launchError)
    assert.equal(attempts, 1, 'no retry without a repaired link')
    assert.equal(f.logs.length, 1)
    assert.match(f.logs[0], new RegExp(`^${CODEX_HOST_REPAIR_FAILED_PREFIX} \\(EACCES\\); repair by hand: ln -sfn `))
    assert.equal(fs.existsSync(f.hostLinkPath), false)
  } finally {
    f.cleanup()
  }
})
