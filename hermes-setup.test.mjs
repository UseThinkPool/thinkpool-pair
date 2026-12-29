import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import YAML from 'yaml'
import { hermesCatastrophicGuardPath, hermesGuardPath, refreshHermesCatastrophicGuard, setupHermesRuntime } from './hermes-setup.mjs'

const tempHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hermes-setup-'))

function fakeHermes(home, { existing = false, blockDelegation = true } = {}) {
  const configPath = path.join(home, '.hermes', 'profiles', 'thinkpool', 'config.yaml')
  const allowlistPath = path.join(path.dirname(configPath), 'shell-hooks-allowlist.json')
  let profileExists = existing
  let aliasReady = existing
  const calls = []
  const execFile = (_command, args, options = {}) => {
    calls.push({ args, acceptHooks: options.env?.HERMES_ACCEPT_HOOKS })
    const joined = args.join(' ')
    if (joined === 'profile show thinkpool') {
      if (!profileExists) { const error = new Error('missing'); error.stderr = 'Profile not found'; throw error }
      return `Profile: thinkpool\nPath: ${path.dirname(configPath)}\n${aliasReady ? 'Alias: thinkpool → hermes -p thinkpool\n' : ''}`
    }
    if (args[0] === 'profile' && args[1] === 'create') { profileExists = true; fs.mkdirSync(path.dirname(configPath), { recursive: true }); return 'created' }
    if (joined === 'profile alias thinkpool --name thinkpool') { aliasReady = true; return 'aliased' }
    if (joined.endsWith('config path')) return configPath
    if (joined.endsWith('config show')) {
      const config = YAML.parse(fs.readFileSync(configPath, 'utf8'))
      return `Config: ${configPath}\nModel: {'default': '${config.model.default}', 'provider': '${config.model.provider}'}`
    }
    if (joined.includes('hooks revoke')) { fs.mkdirSync(path.dirname(allowlistPath), { recursive: true }); fs.writeFileSync(allowlistPath, 'revoked\n'); return 'revoked' }
    if (joined.includes('hooks test')) {
      const config = YAML.parse(fs.readFileSync(configPath, 'utf8'))
      assert.equal(config.hooks.pre_tool_call.at(-1).matcher, '^(delegate_task|terminal)$')
      assert.equal(options.env?.HERMES_ACCEPT_HOOKS, '1')
      fs.writeFileSync(allowlistPath, 'approved\n')
      if (args.includes('terminal')) return 'stdout: {"action":"block","message":"Blocked by thinkpool catastrophic-command guard."}'
      return blockDelegation
        ? 'stdout: {"action":"block","message":"thinkpool blocks hidden Hermes delegation."}'
        : 'stdout: {"action":"allow"}'
    }
    if (joined.includes('hooks list')) return "[pre_tool_call]\n matcher='^(delegate_task|terminal)$' (✓ allowed)\n"
    if (joined.includes('hooks doctor')) return 'All shell hooks look healthy.'
    if (joined.endsWith('acp --check')) return 'Hermes ACP check OK'
    if (joined.endsWith('--version')) return 'Hermes Agent v0.18.2'
    throw new Error(`unexpected fake Hermes call: ${joined}`)
  }
  return { configPath, allowlistPath, calls, execFile }
}

test('Hermes setup creates an isolated clone, stable guard and exact hook consent', () => {
  const home = tempHome()
  try {
    const fake = fakeHermes(home)
    const result = setupHermesRuntime({ mode: 'clone', homeDir: home, env: { HOME: home }, execFile: fake.execFile, guardSource: '#!/usr/bin/env node\n' })
    assert.equal(result.available, true)
    assert.equal(result.created, true)
    assert.equal(result.version, '0.18.2')
    assert.equal(result.guardPath, hermesGuardPath({ homeDir: home, env: { HOME: home }, platform: process.platform }))
    assert.equal(fs.statSync(result.guardPath).mode & 0o777, 0o700)
    const create = fake.calls.find(({ args }) => args[0] === 'profile' && args[1] === 'create')
    assert.ok(create.args.includes('--clone'))
    assert.ok(!create.args.includes('--clone-all'))
    assert.ok(fake.calls.some(({ args, acceptHooks }) => args.includes('test') && acceptHooks === '1'))
    const config = YAML.parse(fs.readFileSync(fake.configPath, 'utf8'))
    assert.deepEqual(config.model, { provider: 'nous', default: 'openai/gpt-5.6-luna' })
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
})

test('Hermes setup preserves unrelated hooks and is idempotent for an existing profile', () => {
  const home = tempHome()
  try {
    const fake = fakeHermes(home, { existing: true })
    fs.mkdirSync(path.dirname(fake.configPath), { recursive: true })
    fs.writeFileSync(fake.configPath, YAML.stringify({ model: { default: 'safe-model' }, hooks: { pre_tool_call: [
      { matcher: '^terminal$', command: 'audit-command', timeout: 3 },
      { matcher: '^delegate_task$', command: 'node /old/hermes-delegation-guard.mjs', timeout: 5 },
    ] } }))
    setupHermesRuntime({ homeDir: home, env: { HOME: home }, execFile: fake.execFile, guardSource: 'guard\n' })
    setupHermesRuntime({ homeDir: home, env: { HOME: home }, execFile: fake.execFile, guardSource: 'guard\n' })
    const config = YAML.parse(fs.readFileSync(fake.configPath, 'utf8'))
    assert.deepEqual(config.model, { default: 'openai/gpt-5.6-luna', provider: 'nous' })
    assert.equal(config.hooks.pre_tool_call.filter((entry) => entry.command === 'audit-command').length, 1)
    assert.equal(config.hooks.pre_tool_call.filter((entry) => /hermes-delegation-guard/.test(entry.command)).length, 1)
    assert.equal(fake.calls.some(({ args }) => args[1] === 'create'), false)
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
})

test('Hermes setup requires an explicit clone-or-clean choice for a new profile', () => {
  const home = tempHome()
  try {
    const fake = fakeHermes(home)
    assert.throws(() => setupHermesRuntime({ homeDir: home, env: { HOME: home }, execFile: fake.execFile }), /choose --clone or --clean/)
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
})

test('Hermes setup refuses malformed hook config rather than replacing it', () => {
  const home = tempHome()
  try {
    const fake = fakeHermes(home, { existing: true })
    fs.mkdirSync(path.dirname(fake.configPath), { recursive: true })
    fs.writeFileSync(fake.configPath, 'hooks: unsafe-scalar\n')
    assert.throws(() => setupHermesRuntime({ homeDir: home, env: { HOME: home }, execFile: fake.execFile }), /hooks config is not a mapping/)
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
})

test('Hermes setup refuses malformed model config rather than replacing it', () => {
  const home = tempHome()
  try {
    const fake = fakeHermes(home, { existing: true })
    fs.mkdirSync(path.dirname(fake.configPath), { recursive: true })
    fs.writeFileSync(fake.configPath, 'model: unsafe-scalar\n')
    assert.throws(() => setupHermesRuntime({ homeDir: home, env: { HOME: home }, execFile: fake.execFile }), /model config is not a mapping/)
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
})

test('Hermes setup restores the prior config and guard when safety verification fails', () => {
  const home = tempHome()
  try {
    const fake = fakeHermes(home, { existing: true, blockDelegation: false })
    const guardPath = hermesGuardPath({ homeDir: home, env: { HOME: home }, platform: process.platform })
    const catastrophicPath = hermesCatastrophicGuardPath({ homeDir: home, env: { HOME: home }, platform: process.platform })
    const originalConfig = 'model:\n  default: prior-model\n'
    const originalGuard = 'prior guard\n'
    const originalCatastrophic = 'prior catastrophic guard\n'
    const originalAllowlist = 'prior allowlist\n'
    fs.mkdirSync(path.dirname(fake.configPath), { recursive: true })
    fs.mkdirSync(path.dirname(guardPath), { recursive: true })
    fs.writeFileSync(fake.configPath, originalConfig, { mode: 0o640 })
    fs.writeFileSync(guardPath, originalGuard, { mode: 0o750 })
    fs.writeFileSync(catastrophicPath, originalCatastrophic, { mode: 0o640 })
    fs.writeFileSync(fake.allowlistPath, originalAllowlist, { mode: 0o640 })
    const originalGuardMtime = fs.statSync(guardPath).mtimeMs
    assert.throws(
      () => setupHermesRuntime({ homeDir: home, env: { HOME: home }, execFile: fake.execFile, guardSource: 'replacement guard\n' }),
      /did not report an explicit block/,
    )
    assert.equal(fs.readFileSync(fake.configPath, 'utf8'), originalConfig)
    assert.equal(fs.readFileSync(guardPath, 'utf8'), originalGuard)
    assert.equal(fs.readFileSync(catastrophicPath, 'utf8'), originalCatastrophic)
    assert.equal(fs.readFileSync(fake.allowlistPath, 'utf8'), originalAllowlist)
    assert.equal(fs.statSync(fake.configPath).mode & 0o777, 0o640)
    assert.equal(fs.statSync(guardPath).mode & 0o777, 0o750)
    assert.equal(fs.statSync(catastrophicPath).mode & 0o777, 0o640)
    assert.equal(fs.statSync(fake.allowlistPath).mode & 0o777, 0o640)
    assert.ok(Math.abs(fs.statSync(guardPath).mtimeMs - originalGuardMtime) < 0.01)
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
})

test('a bridge update refreshes an installed Hermes guard, and never installs one', () => {
  const home = tempHome()
  try {
    const options = { homeDir: home, env: { HOME: home }, platform: process.platform }
    const installed = hermesCatastrophicGuardPath(options)
    assert.equal(refreshHermesCatastrophicGuard(options), false)
    assert.equal(fs.existsSync(installed), false)
    fs.mkdirSync(path.dirname(installed), { recursive: true })
    fs.writeFileSync(installed, 'old guard\n')
    assert.equal(refreshHermesCatastrophicGuard(options), true)
    assert.equal(fs.readFileSync(installed, 'utf8'), fs.readFileSync(new URL('./catastrophic-command-guard.mjs', import.meta.url), 'utf8'))
    assert.equal(refreshHermesCatastrophicGuard(options), false)
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
})

test('Hermes setup paths honor Linux XDG and Windows local app-data roots', () => {
  assert.equal(hermesGuardPath({ homeDir: '/home/test', env: { XDG_DATA_HOME: '/data' }, platform: 'linux' }), path.join('/data', 'thinkpool-pair', 'hermes-delegation-guard.mjs'))
  assert.equal(hermesGuardPath({ homeDir: 'C:\\Users\\test', env: { LOCALAPPDATA: 'D:\\Local' }, platform: 'win32' }), path.join('D:\\Local', 'thinkpool-pair', 'hermes-delegation-guard.mjs'))
})
