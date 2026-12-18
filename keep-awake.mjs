/* keep-awake.mjs — one explicit, machine-wide bridge preference with a
   platform-native implementation. The assertion is SYSTEM-only: it never asks
   any platform to keep the display lit, so normal dimming, display sleep, and
   screen locking remain available.

   The helper is deliberately tied to the bridge PID. A crash, Ctrl-C, update,
   or service-manager replacement therefore releases the assertion without a
   sticky machine-level power-policy change. */

import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const SETTINGS_FILE = 'settings.json'

function settingsPath(home = os.homedir()) {
  return path.join(home, '.thinkpool-pair', SETTINGS_FILE)
}

export function loadKeepAwakePreference({ home = os.homedir(), fsImpl = fs } = {}) {
  try { return JSON.parse(fsImpl.readFileSync(settingsPath(home), 'utf8')).keepAwake === true }
  catch { return false }
}

export function saveKeepAwakePreference(enabled, { home = os.homedir(), fsImpl = fs } = {}) {
  const file = settingsPath(home)
  const dir = path.dirname(file)
  let current = {}
  try { current = JSON.parse(fsImpl.readFileSync(file, 'utf8')) || {} } catch { /* first setting */ }
  const next = { ...current, keepAwake: enabled === true }
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`
  try {
    fsImpl.mkdirSync(dir, { recursive: true })
    fsImpl.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fsImpl.renameSync(tmp, file)
    return true
  } catch {
    try { fsImpl.rmSync(tmp, { force: true }) } catch { /* noop */ }
    return false
  }
}

export function explicitKeepAwakeChoice(argv = []) {
  const dash = argv.indexOf('--')
  const own = dash >= 0 ? argv.slice(0, dash) : argv
  if (own.includes('--no-keep-awake')) return false
  if (own.includes('--keep-awake')) return true
  return null
}

export function keepAwakeEnabled(argv = [], { env = process.env, loadPreference = loadKeepAwakePreference } = {}) {
  const explicit = explicitKeepAwakeChoice(argv)
  if (explicit !== null) return explicit
  if (env.THINKPOOL_PAIR_KEEP_AWAKE === '1') return true
  if (env.THINKPOOL_PAIR_KEEP_AWAKE === '0') return false
  return loadPreference() === true
}

const WINDOWS_HELPER = (parentPid) => [
  '$ErrorActionPreference = "Stop"',
  'Add-Type -TypeDefinition \'using System; using System.Runtime.InteropServices; public static class ThinkpoolPower { [DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags); }\'',
  // ES_CONTINUOUS | ES_SYSTEM_REQUIRED. ES_DISPLAY_REQUIRED (0x2) is intentionally absent.
  '[ThinkpoolPower]::SetThreadExecutionState([uint32]0x80000001) | Out-Null',
  `try { while (Get-Process -Id ${parentPid} -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 5 } }`,
  'finally { [ThinkpoolPower]::SetThreadExecutionState([uint32]0x80000000) | Out-Null }',
].join('; ')

// Pure command construction keeps the display-sleep contract testable on any host.
export function keepAwakeCommand(platform, parentPid, { node = process.execPath, modulePath = fileURLToPath(import.meta.url) } = {}) {
  if (!Number.isInteger(parentPid) || parentPid <= 0) throw new Error('keep-awake requires a live bridge pid')
  if (platform === 'darwin') {
    // -i is the idle SYSTEM-sleep assertion. Do not add -d (display).
    // -w makes caffeinate release automatically when the bridge PID exits.
    return { command: '/usr/bin/caffeinate', args: ['-i', '-w', String(parentPid)], adapter: 'caffeinate' }
  }
  if (platform === 'linux') {
    // Inhibit the sleep operation, not desktop "idle" handling: an idle inhibitor
    // can also suppress screen blanking in some desktop environments. The tiny Node
    // waiter exits with the parent, releasing systemd-logind's inhibitor lock.
    return {
      command: 'systemd-inhibit',
      args: ['--what=sleep', '--mode=block', '--who=thinkpool', '--why=Keep the thinkpool bridge reachable', '--', node, modulePath, '--wait-for', String(parentPid)],
      adapter: 'systemd-inhibit',
    }
  }
  if (platform === 'win32') {
    return {
      command: 'powershell.exe',
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', WINDOWS_HELPER(parentPid)],
      adapter: 'Windows power request',
    }
  }
  return null
}

export function startKeepAwake({
  enabled,
  platform = process.platform,
  parentPid = process.pid,
  spawnImpl = spawn,
  stderr = process.stderr,
  accountChild = process.env.THINKPOOL_PAIR_ACCOUNT_CHILD === '1',
} = {}) {
  if (!enabled || accountChild) return null
  let spec
  try { spec = keepAwakeCommand(platform, parentPid) }
  catch (error) { stderr.write(`  ⚠ keep-awake unavailable: ${error?.message || error}\n`); return null }
  if (!spec) {
    stderr.write(`  ⚠ keep-awake is not supported on ${platform}; bridge startup will continue normally.\n`)
    return null
  }

  let child
  const startedAt = Date.now()
  try {
    child = spawnImpl(spec.command, spec.args, { stdio: 'ignore', windowsHide: true })
    child.once?.('spawn', () => {
      stderr.write(`  ◆ keep-awake ON via ${spec.adapter}: system sleep is inhibited while this bridge runs.\n    Your screen can still dim, lock, and turn off normally.\n`)
    })
    child.once?.('error', (error) => {
      stderr.write(`  ⚠ keep-awake could not start (${spec.adapter}: ${error?.message || error}); bridge startup will continue normally.\n`)
    })
    child.once?.('exit', (code) => {
      if (code && Date.now() - startedAt < 30_000) stderr.write(`  ⚠ keep-awake helper exited early (${spec.adapter}, code ${code}); the computer may sleep normally.\n`)
    })
    child.unref?.()
    return child
  } catch (error) {
    stderr.write(`  ⚠ keep-awake could not start (${spec.adapter}: ${error?.message || error}); bridge startup will continue normally.\n`)
    return null
  }
}

async function waitForProcess(pid) {
  for (;;) {
    try { process.kill(pid, 0) } catch { return }
    await new Promise((resolve) => setTimeout(resolve, 5_000))
  }
}

// Linux systemd-inhibit owns this helper as its COMMAND. It holds no power
// assertion itself; its lifetime simply matches the bridge process.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === '--wait-for') {
  const pid = Number(process.argv[3])
  if (Number.isInteger(pid) && pid > 0) await waitForProcess(pid)
}
