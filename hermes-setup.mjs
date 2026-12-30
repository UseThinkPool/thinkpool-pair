import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import YAML from 'yaml'
import { hermesGatewayGuardEntry, hermesUsesGateway, probeHermesRuntime, HERMES_VERSION } from './hermes-probe.mjs'
import { HERMES_GATEWAY_TOOLSETS } from './hermes-policy.mjs'

export const HERMES_PROFILE = 'thinkpool'
export const HERMES_PROVIDER = 'nous'
export const HERMES_DEFAULT_MODEL = 'openai/gpt-5.6-luna'
export const HERMES_GUARD_FILENAME = 'hermes-delegation-guard.mjs'
export const HERMES_CATASTROPHIC_FILENAME = 'catastrophic-command-guard.mjs'

const clean = (value) => String(value || '').replace(/[\r\n]+/g, ' ').trim()
const commandText = (guardPath) => `node ${JSON.stringify(guardPath)}`
const isObject = (value) => value != null && typeof value === 'object' && !Array.isArray(value)
const isThinkPoolGuard = (entry) => isObject(entry)
  && (entry.matcher == null || ['^delegate_task$', '^(delegate_task|terminal)$'].includes(entry.matcher))
  && new RegExp(`${HERMES_GUARD_FILENAME.replaceAll('.', '\\.')}( --lane-policy)?$`).test(String(entry.command || '').replace(/["']/g, ''))
// Messaging plugins the Hermes 1.x updater installs into every profile by itself.
// A coding lane never uses them.
const HERMES_DEFAULT_PLUGINS = ['google', 'hermes-mobile-app-connector', 'qqbot', 'weixin']

export function hermesGuardPath({ homeDir = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const dataRoot = platform === 'win32'
    ? (env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local'))
    : (env.XDG_DATA_HOME || path.join(homeDir, '.local', 'share'))
  return path.join(dataRoot, 'thinkpool-pair', HERMES_GUARD_FILENAME)
}

export function hermesCatastrophicGuardPath(options = {}) {
  return path.join(path.dirname(hermesGuardPath(options)), HERMES_CATASTROPHIC_FILENAME)
}

// Hermes runs an INSTALLED copy of the guard, so a bridge update alone leaves an
// existing profile on the old rules. Bring that copy up to date before a lane
// starts. Never creates one: a profile that was never set up stays that way.
export function refreshHermesCatastrophicGuard({
  homeDir = os.homedir(), env = process.env, platform = process.platform, fsImpl = fs,
  source = fs.readFileSync(new URL('./catastrophic-command-guard.mjs', import.meta.url), 'utf8'),
} = {}) {
  const installed = hermesCatastrophicGuardPath({ homeDir, env, platform })
  if (!fsImpl.existsSync(installed) || fsImpl.readFileSync(installed, 'utf8') === source) return false
  atomicWrite(installed, source, { fsImpl, mode: 0o600 })
  return true
}

// ── Hermes 1.x lane policies ─────────────────────────────────────────────────
// One file per native session, next to the installed guard that reads it.
export function hermesLanePolicyPath(sessionId, options = {}) {
  const name = createHash('sha256').update(String(sessionId)).digest('hex')
  return path.join(path.dirname(hermesGuardPath(options)), 'hermes-lanes', `${name}.json`)
}

export function writeHermesLanePolicy(sessionId, policy, { fsImpl = fs, ...options } = {}) {
  if (!sessionId) throw new Error('Hermes lane policy requires a session id')
  const file = hermesLanePolicyPath(sessionId, options)
  wroteLanePolicy = true
  fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  atomicWrite(file, `${JSON.stringify(policy)}\n`, { fsImpl, mode: 0o600 })
  return file
}

// Without its policy file every further tool call in that session is refused.
export function removeHermesLanePolicy(sessionId, { fsImpl = fs, ...options } = {}) {
  if (sessionId) fsImpl.rmSync(hermesLanePolicyPath(sessionId, options), { force: true })
}

// A crashed bridge leaves its files behind. They already grant nothing (the guard
// checks the owning process), so this only keeps a reused pid from reviving one.
// Files with our own pid are leftovers only before this process writes its first.
let wroteLanePolicy = false
export function pruneHermesLanePolicies({ fsImpl = fs, isAlive = (pid) => { try { process.kill(pid, 0); return true } catch (error) { return error?.code === 'EPERM' } }, ...options } = {}) {
  const dir = path.dirname(hermesLanePolicyPath('-', options))
  let names = []
  try { names = fsImpl.readdirSync(dir) } catch { return 0 }
  let removed = 0
  for (const name of names.filter((item) => item.endsWith('.json'))) {
    const file = path.join(dir, name)
    try {
      const pid = JSON.parse(fsImpl.readFileSync(file, 'utf8'))?.bridgePid
      if (Number.isInteger(pid) && isAlive(pid) && (pid !== process.pid || wroteLanePolicy)) continue
    } catch { /* unreadable: remove it */ }
    try { fsImpl.rmSync(file, { force: true }); removed++ } catch { /* another bridge removed it */ }
  }
  return removed
}

// Hermes 1.x loads a repository's own .agents/skills only when the profile trusts
// that repository. 0.x lanes always had them, so trust exactly the lane's root.
export function trustHermesProjectSkills(cwd, configPath, { fsImpl = fs } = {}) {
  let root = path.resolve(cwd)
  while (!fsImpl.existsSync(path.join(root, '.git'))) {
    const parent = path.dirname(root)
    if (parent === root) return false
    root = parent
  }
  if (!fsImpl.existsSync(path.join(root, '.agents', 'skills'))) return false
  root = fsImpl.realpathSync(root)
  const config = YAML.parse(fsImpl.readFileSync(configPath, 'utf8'))
  if (!isObject(config)) return false
  const skills = isObject(config.skills) ? config.skills : (config.skills = {})
  const trusted = [skills.trusted_project_dirs].flat().filter((item) => typeof item === 'string')
  if (trusted.includes(root)) return false
  // Deleted worktrees would otherwise pile up here.
  skills.trusted_project_dirs = [...trusted.filter((item) => fsImpl.existsSync(item)), root]
  atomicWrite(configPath, YAML.stringify(config, { lineWidth: 0 }), { fsImpl, mode: 0o600 })
  return true
}

function atomicWrite(filePath, content, { fsImpl = fs, mode = 0o600 } = {}) {
  fsImpl.mkdirSync(path.dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`
  try {
    fsImpl.writeFileSync(tempPath, content, { mode })
    fsImpl.chmodSync?.(tempPath, mode)
    fsImpl.renameSync(tempPath, filePath)
  } finally {
    try { fsImpl.rmSync(tempPath, { force: true }) } catch { /* already renamed */ }
  }
}

function snapshotFile(filePath, fsImpl) {
  if (!fsImpl.existsSync(filePath)) return null
  return {
    content: fsImpl.readFileSync(filePath),
    mode: fsImpl.statSync(filePath).mode & 0o777,
    atimeMs: fsImpl.statSync(filePath).atimeMs,
    mtimeMs: fsImpl.statSync(filePath).mtimeMs,
  }
}

function restoreFile(filePath, snapshot, fsImpl) {
  if (snapshot) {
    atomicWrite(filePath, snapshot.content, { fsImpl, mode: snapshot.mode })
    fsImpl.utimesSync?.(filePath, snapshot.atimeMs / 1000, snapshot.mtimeMs / 1000)
  }
  else fsImpl.rmSync(filePath, { force: true })
}

function profileAliasReady(output, profile) {
  const escaped = profile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`Alias:\\s+${escaped}\\s+.*hermes\\s+-p\\s+${escaped}`, 'i').test(String(output || ''))
}

export function setupHermesRuntime({
  mode,
  profile = HERMES_PROFILE,
  command = 'hermes',
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
  execFile = execFileSync,
  fsImpl = fs,
  guardSource = fs.readFileSync(new URL('./hermes-delegation-guard.mjs', import.meta.url), 'utf8'),
  catastrophicSource = fs.readFileSync(new URL('./catastrophic-command-guard.mjs', import.meta.url), 'utf8'),
} = {}) {
  if (profile !== HERMES_PROFILE) throw new Error(`thinkpool only manages the isolated Hermes profile ${HERMES_PROFILE}`)
  if (mode != null && mode !== 'clone' && mode !== 'clean') throw new Error('Hermes setup mode must be clone or clean')

  const run = (args, options = {}) => execFile(command, args, {
    encoding: 'utf8', env: options.env || env, timeout: options.timeout || 20_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const profileArgs = ['-p', profile]
  const version = clean(run(['--version'], { timeout: 60_000 })).match(HERMES_VERSION)?.[1] || ''
  const gateway = hermesUsesGateway(version)
  let show = ''
  let created = false
  try { show = run(['profile', 'show', profile]) } catch { /* absent */ }
  if (!/Profile:\s*thinkpool/i.test(show)) {
    if (!mode) throw new Error('No isolated Hermes thinkpool profile exists; choose --clone or --clean')
    const createArgs = ['profile', 'create', profile, '--description', 'Isolated thinkpool Code runtime.']
    if (mode === 'clone') createArgs.push('--clone')
    else createArgs.push('--no-skills')
    run(createArgs, { timeout: 60_000 })
    created = true
    show = run(['profile', 'show', profile])
  }

  if (!profileAliasReady(show, profile)) {
    run(['profile', 'alias', profile, '--name', profile])
    show = run(['profile', 'show', profile])
    if (!profileAliasReady(show, profile)) throw new Error('Hermes did not create the required thinkpool profile alias')
  }

  const rawConfigPath = clean(run([...profileArgs, 'config', 'path']))
  if (!rawConfigPath) throw new Error('Hermes did not report the thinkpool profile config path')
  const configPath = rawConfigPath.startsWith('~') ? path.join(homeDir, rawConfigPath.slice(1).replace(/^[/\\]/, '')) : path.resolve(rawConfigPath)
  const profilePathMatch = String(show).match(/^Path:\s*(.+)$/mi)
  if (!profilePathMatch) throw new Error('Hermes did not report the isolated thinkpool profile path')
  const profilePath = profilePathMatch[1].trim().startsWith('~')
    ? path.join(homeDir, profilePathMatch[1].trim().slice(1).replace(/^[/\\]/, ''))
    : path.resolve(profilePathMatch[1].trim())
  const relativeConfig = path.relative(profilePath, configPath)
  if (relativeConfig.startsWith('..') || path.isAbsolute(relativeConfig)) throw new Error('Hermes reported a config path outside the isolated thinkpool profile')
  let config = {}
  if (fsImpl.existsSync(configPath)) {
    const parsed = YAML.parse(fsImpl.readFileSync(configPath, 'utf8'))
    if (parsed != null && !isObject(parsed)) throw new Error('Hermes thinkpool config is not a YAML mapping; refusing to overwrite it')
    config = parsed || {}
  }
  if (config.hooks != null && !isObject(config.hooks)) throw new Error('Hermes thinkpool hooks config is not a mapping; refusing to overwrite it')
  if (config.model != null && !isObject(config.model)) throw new Error('Hermes thinkpool model config is not a mapping; refusing to overwrite it')
  const model = config.model ||= {}
  model.provider = HERMES_PROVIDER
  model.default = HERMES_DEFAULT_MODEL
  // Provider-specific transport overrides from a cloned profile must never
  // survive into thinkpool's Nous-only runtime.
  delete model.base_url
  delete model.api_mode
  const hooks = config.hooks ||= {}
  if (hooks.pre_tool_call != null && !Array.isArray(hooks.pre_tool_call)) throw new Error('Hermes pre_tool_call hooks are not a list; refusing to overwrite them')
  const prior = hooks.pre_tool_call || []
  hooks.pre_tool_call = [
    ...prior.filter((entry) => !isThinkPoolGuard(entry)),
    gateway
      ? hermesGatewayGuardEntry(hermesGuardPath({ homeDir, env, platform }))
      : { matcher: '^(delegate_task|terminal)$', command: commandText(hermesGuardPath({ homeDir, env, platform })), timeout: 5 },
  ]
  if (gateway) {
    config.platform_toolsets = { ...(isObject(config.platform_toolsets) ? config.platform_toolsets : {}), acp: [...HERMES_GATEWAY_TOOLSETS] }
    // Keep the lane's thinkpool tools directly callable instead of behind search.
    config.tools = { ...(isObject(config.tools) ? config.tools : {}) }
    config.tools.tool_search = { ...(isObject(config.tools.tool_search) ? config.tools.tool_search : {}), enabled: 'off' }
    const plugins = isObject(config.plugins) ? config.plugins : {}
    const listed = (value) => (Array.isArray(value) ? value : [])
    config.plugins = {
      ...plugins,
      enabled: listed(plugins.enabled).filter((name) => !HERMES_DEFAULT_PLUGINS.includes(name)),
      disabled: [...new Set([...listed(plugins.disabled), ...HERMES_DEFAULT_PLUGINS])],
    }
  }

  const guardPath = hermesGuardPath({ homeDir, env, platform })
  const catastrophicPath = hermesCatastrophicGuardPath({ homeDir, env, platform })
  const allowlistPath = path.join(profilePath, 'shell-hooks-allowlist.json')
  const guardSnapshot = snapshotFile(guardPath, fsImpl)
  const catastrophicSnapshot = snapshotFile(catastrophicPath, fsImpl)
  const configSnapshot = snapshotFile(configPath, fsImpl)
  const allowlistSnapshot = snapshotFile(allowlistPath, fsImpl)
  try {
    atomicWrite(guardPath, guardSource, { fsImpl, mode: 0o700 })
    atomicWrite(catastrophicPath, catastrophicSource, { fsImpl, mode: 0o600 })
    atomicWrite(configPath, YAML.stringify(config, { lineWidth: 0 }), { fsImpl, mode: 0o600 })

    const consentEnv = { ...env, HERMES_ACCEPT_HOOKS: '1' }
    // Hermes does not refresh an existing approval when the same command's
    // script mtime changes. Revoke only thinkpool's exact guard command, then
    // let the synthetic test consent to that exact command again.
    const guardCommand = hooks.pre_tool_call.at(-1).command
    run([...profileArgs, 'hooks', 'revoke', guardCommand], { env: consentEnv })
    // 1.x records consent only when a command that starts the agent registers it.
    if (gateway) run([...profileArgs, '--accept-hooks', 'acp', '--check'], { env: consentEnv, timeout: 60_000 })
    const testOutput = run([...profileArgs, 'hooks', 'test', 'pre_tool_call', '--for-tool', 'delegate_task'], { env: consentEnv })
    if (!/(?:action|decision)["']?\s*[:=]\s*["']block/i.test(testOutput)
      || !/thinkpool blocks hidden Hermes delegation/i.test(testOutput)) {
      throw new Error('Hermes ran the thinkpool delegation guard but did not report an explicit block')
    }
    run([...profileArgs, 'hooks', 'doctor'], { env: consentEnv })
    run([...profileArgs, 'acp', '--check'], { env: consentEnv })
    const probe = probeHermesRuntime({ command, prefixArgs: profileArgs, execFile, env: gateway ? env : consentEnv, fsImpl })
    if (!probe.available) throw new Error(`Hermes setup did not pass the final runtime probe: ${probe.reason || 'unavailable'}`)
    return { ...probe, profile, created, mode: created ? mode : 'existing', guardPath, configPath }
  } catch (error) {
    try {
      restoreFile(configPath, configSnapshot, fsImpl)
      restoreFile(guardPath, guardSnapshot, fsImpl)
      restoreFile(catastrophicPath, catastrophicSnapshot, fsImpl)
      restoreFile(allowlistPath, allowlistSnapshot, fsImpl)
    } catch (rollbackError) {
      error.message = `${error.message}; rollback also failed: ${clean(rollbackError.message)}`
    }
    throw error
  }
}
