import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const clean = (value) => String(value || '').replace(/[\r\n]+/g, ' ').trim()

const INSTALL = /Install directory:\s*(.+?)(?:\r?\n|$)/i
const PROFILE = /Config:\s*(.+?)(?:\r?\n|$)/i
const NOUS_PROVIDER = /Model:\s*\{[^\r\n]*['"]provider['"]\s*:\s*['"]nous['"][^\r\n]*\}/i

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
  try {
    const versionOutput = execFile(command, [...prefixArgs, '--version'], { encoding: 'utf8', env, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] })
    const version = clean(versionOutput).match(/Hermes Agent v([^\s]+)/i)?.[1] || null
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
