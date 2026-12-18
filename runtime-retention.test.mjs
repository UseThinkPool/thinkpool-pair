import test from 'node:test'
import assert from 'node:assert/strict'
import {
  installedServiceRuntimeVersion,
  provisionRuntime,
  pruneProvisionedRuntimes,
  runtimeDiskDecision,
  runtimeRetentionPlan,
} from './service.mjs'
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import os from 'node:os'

const HOUR = 60 * 60 * 1000

function makeRuntime(root, version, mtimeMs, { valid = true } = {}) {
  const pkg = join(root, version, 'node_modules', 'thinkpool-pair')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, 'bridge.mjs'), '')
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ version: valid ? version : '0.0.0' }))
  const time = new Date(mtimeMs)
  utimesSync(join(root, version), time, time)
}

test('runtime retention keeps protected and recent runtimes while pruning only stale managed directories', () => {
  const root = mkdtempSync(join(os.tmpdir(), 'tp-retention-'))
  const now = Date.now()
  try {
    for (let index = 0; index < 5; index++) makeRuntime(root, `1.0.${index}`, now - (10 - index) * HOUR)
    makeRuntime(root, '2.0.0', now - 4 * HOUR, { valid: false })
    makeRuntime(root, '2.0.1', now - 10 * 60 * 1000, { valid: false })
    const staleInstall = join(root, '3.0.0.install-999999-1')
    mkdirSync(staleInstall)
    utimesSync(staleInstall, new Date(now - 4 * HOUR), new Date(now - 4 * HOUR))
    const freshInstall = join(root, '3.0.1.install-999998-1')
    mkdirSync(freshInstall)
    writeFileSync(join(root, 'leave-me.txt'), '')
    symlinkSync(join(root, '1.0.0'), join(root, '4.0.0'))

    const options = {
      protectedVersions: ['1.0.1'],
      retainRecent: 2,
      now,
      signal: () => { const error = new Error('gone'); error.code = 'ESRCH'; throw error },
    }
    assert.deepEqual(runtimeRetentionPlan(root, options), ['1.0.0', '1.0.2', '2.0.0', '3.0.0.install-999999-1'])
    assert.deepEqual(pruneProvisionedRuntimes(root, options), ['1.0.0', '1.0.2', '2.0.0', '3.0.0.install-999999-1'])
    assert.equal(existsSync(join(root, '1.0.1')), true)
    assert.equal(existsSync(join(root, '1.0.3')), true)
    assert.equal(existsSync(join(root, '1.0.4')), true)
    assert.equal(existsSync(join(root, '2.0.1')), true)
    assert.equal(existsSync(freshInstall), true)
    assert.equal(lstatSync(join(root, '4.0.0')).isSymbolicLink(), true)
    assert.equal(existsSync(join(root, 'leave-me.txt')), true)
    assert.deepEqual(pruneProvisionedRuntimes(root, options), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('runtime disk decision enforces a reserve and supports an explicit override', () => {
  const gib = 1024 * 1024 * 1024
  assert.equal(runtimeDiskDecision(3 * gib, { env: {} }).ok, false)
  assert.equal(runtimeDiskDecision(4 * gib, { env: {} }).ok, true)
  assert.equal(runtimeDiskDecision(0, { env: { TP_RUNTIME_DISK_GUARD_OFF: '1' } }).ok, true)
  assert.equal(runtimeDiskDecision(700 * 1024 * 1024, { env: { TP_RUNTIME_DISK_MIN_MIB: '600' } }).ok, true)
})

test('provisioning refuses concurrent work before npm or retention can run', () => {
  const root = mkdtempSync(join(os.tmpdir(), 'tp-retention-lock-'))
  try {
    writeFileSync(join(root, '.provision.lock'), JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: 'held' }))
    let installs = 0
    assert.throws(() => provisionRuntime('9.9.9', {
      root,
      exec: () => { installs++ },
      admit: () => ({ ok: true }),
      disk: () => ({ ok: true }),
    }), /already in progress/)
    assert.equal(installs, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('provisioning recovers an old malformed lock without weakening the fresh-lock boundary', () => {
  const root = mkdtempSync(join(os.tmpdir(), 'tp-retention-stale-lock-'))
  const lock = join(root, '.provision.lock')
  try {
    writeFileSync(lock, '{partial')
    const old = new Date(Date.now() - 2 * HOUR)
    utimesSync(lock, old, old)
    let installs = 0
    const entry = provisionRuntime('9.9.8', {
      root,
      exec: (command) => {
        installs++
        const prefix = command.match(/--prefix '([^']+)'/)?.[1]
        const pkg = join(prefix, 'node_modules', 'thinkpool-pair')
        mkdirSync(pkg, { recursive: true })
        writeFileSync(join(pkg, 'bridge.mjs'), '')
        writeFileSync(join(pkg, 'package.json'), JSON.stringify({ version: '9.9.8' }))
      },
      admit: () => ({ ok: true }),
      disk: () => ({ ok: true }),
    })
    assert.equal(installs, 1)
    assert.equal(existsSync(entry), true)
    assert.equal(existsSync(lock), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('provisioning prunes before disk admission and never invokes npm when disk remains low', () => {
  const root = mkdtempSync(join(os.tmpdir(), 'tp-retention-disk-'))
  const now = Date.now()
  try {
    makeRuntime(root, '1.0.0', now - 5 * HOUR)
    makeRuntime(root, '1.0.1', now - 4 * HOUR)
    makeRuntime(root, '1.0.2', now - 3 * HOUR)
    let installs = 0
    assert.throws(() => provisionRuntime('2.0.0', {
      root,
      exec: () => { installs++ },
      admit: () => ({ ok: true }),
      disk: () => ({ ok: false, reason: 'Host disk space is critically low.' }),
    }), /disk space is critically low/i)
    assert.equal(installs, 0)
    assert.equal(existsSync(join(root, '1.0.0')), false)
    assert.equal(existsSync(join(root, '1.0.1')), true)
    assert.equal(existsSync(join(root, '1.0.2')), true)
    assert.equal(existsSync(join(root, '.provision.lock')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('installed service runtime parsing protects exactly one configured version', () => {
  const configured = '<string>/Users/x/.thinkpool-pair/runtimes/7.8.9/node_modules/thinkpool-pair/bridge.mjs</string>'
  assert.equal(installedServiceRuntimeVersion(null, { platform: 'darwin', readFile: () => configured }), '7.8.9')
  assert.equal(installedServiceRuntimeVersion(null, { platform: 'darwin', readFile: () => `${configured}\nruntimes/8.0.0/bridge.mjs` }), null)
})
