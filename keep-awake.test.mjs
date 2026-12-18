import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  explicitKeepAwakeChoice,
  keepAwakeCommand,
  keepAwakeEnabled,
  loadKeepAwakePreference,
  saveKeepAwakePreference,
  startKeepAwake,
} from './keep-awake.mjs'

test('platform adapters inhibit system sleep without requesting an illuminated display', () => {
  const mac = keepAwakeCommand('darwin', 123)
  assert.equal(mac.command, '/usr/bin/caffeinate')
  assert.deepEqual(mac.args, ['-i', '-w', '123'])
  assert.ok(!mac.args.includes('-d'), 'macOS must not assert display-required')

  const linux = keepAwakeCommand('linux', 123, { node: '/node', modulePath: '/keep-awake.mjs' })
  assert.equal(linux.command, 'systemd-inhibit')
  assert.ok(linux.args.includes('--what=sleep'))
  assert.ok(!linux.args.some((arg) => arg.includes('idle')), 'desktop idle inhibition can suppress display dimming')
  assert.deepEqual(linux.args.slice(-4), ['/node', '/keep-awake.mjs', '--wait-for', '123'])

  const windows = keepAwakeCommand('win32', 123)
  assert.equal(windows.command, 'powershell.exe')
  const script = windows.args.at(-1)
  assert.match(script, /SetThreadExecutionState/)
  assert.match(script, /0x80000001/) // ES_CONTINUOUS | ES_SYSTEM_REQUIRED
  assert.doesNotMatch(script, /ES_DISPLAY_REQUIRED|0x80000002|0x00000002/)
  assert.match(script, /Get-Process -Id 123/)
})

test('keep-awake preference is durable, private, and preserves future settings', () => {
  const home = mkdtempSync(join(tmpdir(), 'thinkpool-awake-'))
  try {
    const dir = join(home, '.thinkpool-pair')
    mkdirSync(dir)
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ futureSetting: 'kept' }))
    assert.equal(loadKeepAwakePreference({ home }), false)
    assert.equal(saveKeepAwakePreference(true, { home }), true)
    assert.equal(loadKeepAwakePreference({ home }), true)
    const stored = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
    assert.equal(stored.futureSetting, 'kept')
    assert.equal(stored.keepAwake, true)
    assert.equal(saveKeepAwakePreference(false, { home }), true)
    assert.equal(loadKeepAwakePreference({ home }), false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('explicit CLI flags override the saved preference and ignore agent arguments', () => {
  assert.equal(explicitKeepAwakeChoice(['--keep-awake']), true)
  assert.equal(explicitKeepAwakeChoice(['--no-keep-awake']), false)
  assert.equal(explicitKeepAwakeChoice(['ROOM', '--', 'agent', '--keep-awake']), null)
  assert.equal(keepAwakeEnabled([], { env: {}, loadPreference: () => true }), true)
  assert.equal(keepAwakeEnabled(['--no-keep-awake'], { env: {}, loadPreference: () => true }), false)
  assert.equal(keepAwakeEnabled(['--keep-awake'], { env: {}, loadPreference: () => false }), true)
})

test('helper startup is best-effort, detached, and reports the display-sleep guarantee', () => {
  const child = new EventEmitter()
  let unref = 0
  child.unref = () => { unref += 1 }
  let launched = null
  let output = ''
  const result = startKeepAwake({
    enabled: true,
    platform: 'darwin',
    parentPid: 456,
    accountChild: false,
    spawnImpl: (command, args, options) => { launched = { command, args, options }; return child },
    stderr: { write: (text) => { output += text } },
  })
  child.emit('spawn')
  assert.equal(result, child)
  assert.equal(unref, 1)
  assert.equal(launched.command, '/usr/bin/caffeinate')
  assert.equal(launched.options.windowsHide, true)
  assert.match(output, /screen can still dim, lock, and turn off normally/i)
})

test('account room children never create duplicate keep-awake assertions', () => {
  const previous = process.env.THINKPOOL_PAIR_ACCOUNT_CHILD
  process.env.THINKPOOL_PAIR_ACCOUNT_CHILD = '1'
  try {
    let spawned = false
    const result = startKeepAwake({ enabled: true, accountChild: true, spawnImpl: () => { spawned = true } })
    assert.equal(result, null)
    assert.equal(spawned, false)
  } finally {
    if (previous === undefined) delete process.env.THINKPOOL_PAIR_ACCOUNT_CHILD
    else process.env.THINKPOOL_PAIR_ACCOUNT_CHILD = previous
  }
})
