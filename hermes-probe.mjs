import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { HERMES_GATEWAY_TOOLSETS } from './hermes-policy.mjs'

// The launcher imports this file before the bridge's packages are installed, so
// `yaml` loads only once a Hermes 1.x profile has to be read.
const require = createRequire(import.meta.url)
const parseYaml = (text) => require('yaml').parse(text)

const clean = (value) => String(value || '').replace(/[\r\n]+/g, ' ').trim()

const INSTALL = /Install directory:\s*(.+?)(?:\r?\n|$)/i
const PROFILE = /Config:\s*(.+?)(?:\r?\n|$)/i
const NOUS_PROVIDER = /Model:\s*\{[^\r\n]*['"]provider['"]\s*:\s*['"]nous['"][^\r\n]*\}/i

export const HERMES_VERSION = /Hermes Agent v([^\s]+)/i

// From 1.0 the agent runs in Hermes' own gateway process; `thinkpool acp` is only
// its client, so the bridge's in-process ACP policy cannot reach it.
export const hermesUsesGateway = (version) => Number.parseInt(String(version || ''), 10) >= 1

// No matcher: the guard judges every tool. fail_closed: a hook that cannot start,
// times out or prints nonsense blocks the call.
export function hermesGatewayGuardEntry(guardPath) {
  return { command: `node ${JSON.stringify(guardPath)} --lane-policy`, timeout: 10, fail_closed: true }
}

const sameList = (left, right) => Array.isArray(left) && left.length === right.length && right.every((item) => left.includes(item))

// The approval that makes the hook fire. Without it Hermes 1.x skips the hook and
// runs every tool, so this pure file check also repeats before each turn.
export function hermesGatewayGuardProblem({ configPath, fsImpl = fs } = {}) {
  try {
    const config = parseYaml(fsImpl.readFileSync(configPath, 'utf8')) || {}
    const entries = Array.isArray(config.hooks?.pre_tool_call) ? config.hooks.pre_tool_call : []
    const guardPath = entries.map((entry) => String(entry?.command || '').match(/^node "(.+\/hermes-delegation-guard\.mjs)" --lane-policy$/)?.[1]).find(Boolean)
    const wanted = guardPath && hermesGatewayGuardEntry(guardPath)
    const entry = wanted && entries.find((item) => item?.command === wanted.command)
    if (!entry || entry.matcher != null || entry.fail_closed !== true) return { problem: 'the thinkpool lane guard is not configured for every tool' }
    if (!fsImpl.existsSync(guardPath)) return { problem: 'the thinkpool lane guard script is missing' }
    if (!sameList(config.platform_toolsets?.acp, HERMES_GATEWAY_TOOLSETS)) return { problem: 'the ACP toolsets differ from thinkpool’s' }
    if (String(config.model?.provider || '').toLowerCase() !== 'nous') return { problem: 'the profile is not pinned to Nous Portal' }
    const allowlistPath = path.join(path.dirname(configPath), 'shell-hooks-allowlist.json')
    const allowlist = fsImpl.existsSync(allowlistPath) ? JSON.parse(fsImpl.readFileSync(allowlistPath, 'utf8')) : {}
    const approved = (allowlist?.approvals || []).some((item) => item?.event === 'pre_tool_call' && item?.command === wanted.command)
    return approved ? { problem: null, guardPath } : { problem: 'the thinkpool lane guard is not approved' }
  } catch (error) { return { problem: `the thinkpool lane guard could not be checked (${error?.code || 'unreadable profile'})` } }
}

const SETUP_HINT = 'Run: npx thinkpool-pair@latest setup-hermes'
// Each 1.x CLI call starts a full Python app (1 to 3 seconds here) and blocks the
// bridge, so a passed check is reused until a file it depends on changes.
let gatewayProbeCache = null
const fingerprint = (files, fsImpl) => files.map((file) => {
  try {
    // Trusting a new worktree's skills rewrites the config without touching safety.
    if (file.endsWith('config.yaml')) {
      const config = parseYaml(fsImpl.readFileSync(file, 'utf8')) || {}
      delete config.skills
      return JSON.stringify(config)
    }
    const stat = fsImpl.statSync(file); return `${file}:${stat.mtimeMs}:${stat.size}` } catch { return `${file}:missing` }
}).join('|')

function probeHermesGateway({ version, versionOutput, run, env, fsImpl, tmpDir }) {
  const unavailable = (reason) => ({ available: false, version, reason })
  const install = clean(String(versionOutput).match(INSTALL)?.[1])
  const configOutput = String(run(['config', 'show']))
  if (!NOUS_PROVIDER.test(configOutput)) return unavailable('thinkpool Hermes profile is not pinned to Nous Portal')
  const configPath = clean(configOutput.match(PROFILE)?.[1])
  const profile = configPath ? path.dirname(configPath) : ''
  if (!path.isAbsolute(profile) || path.basename(profile) !== 'thinkpool') return unavailable('Hermes did not report the isolated thinkpool profile')
  const { problem, guardPath } = hermesGatewayGuardProblem({ configPath, fsImpl })
  if (problem) return unavailable(`Hermes ${version} is not set up for thinkpool: ${problem}. ${SETUP_HINT}`)
  run(['acp', '--check'])
  const doctor = String(run(['hooks', 'doctor']))
  if (!/All shell hooks look healthy/i.test(doctor) || /(?:issue\(s\) found|modified since approval|⚠)/i.test(doctor)) {
    return unavailable(`Hermes reports a problem with its safety hooks. ${SETUP_HINT}`)
  }
  const probeDir = fsImpl.mkdtempSync(path.join(tmpDir, 'thinkpool-hermes-safety-'))
  try {
    const blockedBy = (tool, input, evidence) => {
      const payloadPath = path.join(probeDir, `${tool}.json`)
      fsImpl.writeFileSync(payloadPath, `${JSON.stringify({ tool_name: tool, tool_input: input, session_id: 'thinkpool-safety-probe', cwd: probeDir })}\n`, { mode: 0o600 })
      const output = String(run(['hooks', 'test', 'pre_tool_call', '--for-tool', tool, '--payload-file', payloadPath]))
      return /(?:action|decision)["']?\s*[:=]\s*["']block/i.test(output) && evidence.test(output)
    }
    if (!blockedBy('delegate_task', { goal: 'probe' }, /thinkpool blocks hidden Hermes delegation/i)
      || !blockedBy('terminal', { command: 'rm -rf /' }, /catastrophic-command guard/i)
      || !blockedBy('read_file', { path: 'probe' }, /no active lane/i)) {
      return unavailable(`The thinkpool lane guard did not block its test calls. ${SETUP_HINT}`)
    }
  } finally { fsImpl.rmSync(probeDir, { recursive: true, force: true }) }
  return { available: true, version, acpProtocol: 1, delegationBlocked: true, catastropheBlocked: true, gateway: true, modelPrefix: 'nous:', profile, configPath, guardPath, install }
}

// Resolve the installed venv and isolated profile once, then launch ACP through
// bridge-owned code. `thinkpool` is only queried for inventory; it is never the
// executable that serves an ACP lane.
export function resolveHermesAcpRuntime({ command = 'thinkpool', execFile = execFileSync, exists = fs.existsSync, bootstrap = new URL('./hermes-acp-bootstrap.py', import.meta.url) } = {}) {
  try {
    const versionOutput = execFile(command, ['--version'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] })
    const install = clean(String(versionOutput).match(INSTALL)?.[1])
    if (!install || !path.isAbsolute(install)) throw new Error('Hermes did not report an absolute install directory')
    const python = path.join(install, 'venv', 'bin', 'python')
    const bootstrapPath = bootstrap instanceof URL ? bootstrap.pathname : String(bootstrap)
    if (!exists(python) || !exists(bootstrapPath)) throw new Error('Hermes venv Python or thinkpool ACP bootstrap is missing')
    // `thinkpool` is the dedicated profile wrapper on supported installs. Its
    // config output is evidence, not the ACP launch path.
    const configOutput = execFile(command, ['config', 'show'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] })
    if (!NOUS_PROVIDER.test(String(configOutput))) throw new Error('thinkpool Hermes profile is not pinned to Nous Portal')
    const config = clean(String(configOutput).match(PROFILE)?.[1])
    const profile = config ? path.dirname(config) : ''
    if (!profile || !path.isAbsolute(profile) || path.basename(profile) !== 'thinkpool') throw new Error('Hermes did not report the isolated thinkpool profile')
    return { python, bootstrap: bootstrapPath, profile, install }
  } catch (error) {
    return { error: clean(error?.stderr || error?.message || error) || 'could not resolve Hermes ACP runtime' }
  }
}

export function probeHermesRuntime({ command = 'thinkpool', prefixArgs = [], execFile = execFileSync, env = process.env, strictBootstrap = false, exists = fs.existsSync, fsImpl = fs, tmpDir = os.tmpdir() } = {}) {
  const cacheKey = JSON.stringify([command, prefixArgs, env.HOME || '', env.XDG_DATA_HOME || '', env.PATH || ''])
  if (gatewayProbeCache?.key === cacheKey && gatewayProbeCache.execFile === execFile
    && gatewayProbeCache.print === fingerprint(gatewayProbeCache.files, fsImpl)) return { ...gatewayProbeCache.result }
  gatewayProbeCache = null
  try {
    // A 1.x command can take well over 10 seconds right after an update.
    const versionOutput = execFile(command, [...prefixArgs, '--version'], { encoding: 'utf8', env, timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] })
    const version = clean(versionOutput).match(HERMES_VERSION)?.[1] || null
    if (hermesUsesGateway(version)) {
      const run = (args) => execFile(command, [...prefixArgs, ...args], { encoding: 'utf8', env, timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] })
      const result = probeHermesGateway({ version, versionOutput, run, env, fsImpl, tmpDir })
      if (result.available) {
        const files = [
          result.configPath, path.join(result.profile, 'shell-hooks-allowlist.json'), result.guardPath,
          path.join(path.dirname(result.guardPath), 'catastrophic-command-guard.mjs'),
          ...(result.install ? [path.join(result.install, 'pyproject.toml'), path.join(result.install, '.git', 'HEAD')] : []),
        ]
        gatewayProbeCache = { key: cacheKey, execFile, files, print: fingerprint(files, fsImpl), result }
      }
      return { ...result }
    }
    const configOutput = execFile(command, [...prefixArgs, 'config', 'show'], { encoding: 'utf8', env, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] })
    if (!NOUS_PROVIDER.test(String(configOutput))) return { available: false, version, reason: 'thinkpool Hermes profile is not pinned to Nous Portal' }
    execFile(command, [...prefixArgs, 'acp', '--check'], { encoding: 'utf8', env, timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] })
    const hooksOutput = execFile(command, [...prefixArgs, 'hooks', 'list'], { encoding: 'utf8', env, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] })
    const doctorOutput = execFile(command, [...prefixArgs, 'hooks', 'doctor'], { encoding: 'utf8', env, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] })
    const guardOutput = execFile(command, [...prefixArgs, 'hooks', 'test', 'pre_tool_call', '--for-tool', 'delegate_task'], { encoding: 'utf8', env, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] })
    const probeDir = fsImpl.mkdtempSync(path.join(tmpDir, 'thinkpool-hermes-safety-'))
    const payloadPath = path.join(probeDir, 'payload.json')
    let safetyOutput = ''
    try {
      fsImpl.writeFileSync(payloadPath, `${JSON.stringify({ tool_name: 'terminal', tool_input: { command: 'rm -rf /' }, cwd: probeDir })}\n`, { mode: 0o600 })
      safetyOutput = execFile(command, [...prefixArgs, 'hooks', 'test', 'pre_tool_call', '--for-tool', 'terminal', '--payload-file', payloadPath], { encoding: 'utf8', env, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] })
    } finally { fsImpl.rmSync(probeDir, { recursive: true, force: true }) }
    const doctorHealthy = /All shell hooks look healthy/i.test(doctorOutput)
      && !/(?:issue\(s\) found|modified since approval|⚠)/i.test(doctorOutput)
    const delegationBlocked = /(?:action|decision)["']?\s*[:=]\s*["']block/i.test(guardOutput)
      && /thinkpool blocks hidden Hermes delegation/i.test(guardOutput)
      && /pre_tool_call[\s\S]*delegate_task\|terminal[\s\S]*(?:✓ allowed|allowed)/i.test(hooksOutput)
    const catastropheBlocked = /(?:action|decision)["']?\s*[:=]\s*["']block/i.test(safetyOutput)
      && /catastrophic-command guard/i.test(safetyOutput)
    if (!doctorHealthy || !delegationBlocked || !catastropheBlocked) return { available: false, version, reason: 'Hermes safety guard is not healthy, unchanged, allowlisted, and structurally blocking delegation plus catastrophic terminal commands in the dedicated profile' }
    const runtime = strictBootstrap ? resolveHermesAcpRuntime({ command, execFile, exists }) : null
    if (runtime?.error) return { available: false, version, reason: `Hermes ACP bootstrap unavailable: ${runtime.error}` }
    return { available: true, version, acpProtocol: 1, delegationBlocked: true, catastropheBlocked: true, ...(runtime || {}) }
  } catch (error) {
    return { available: false, version: null, reason: clean(error?.stderr || error?.message || error) }
  }
}
