import { execFileSync } from 'node:child_process'

const clean = (value) => String(value || '').replace(/[\r\n]+/g, ' ').trim()
let cached = null

// `agy --version` prints a bare semantic version (1.5.32 on 2026-12-16). Only an
// exact version counts as available; ACP behavior is then proven per session.
export function probeAntigravityRuntime({ command = 'agy', execFile = execFileSync, env = process.env, maxAgeMs = 60_000, now = Date.now } = {}) {
  const useCache = command === 'agy' && execFile === execFileSync
  if (useCache && cached && now() - cached.at < maxAgeMs) return cached.value
  let value
  try {
    const output = execFile(command, ['--version'], { encoding: 'utf8', env, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] })
    const version = clean(output).match(/\b(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\b/)?.[1] || null
    value = version
      ? { available: true, version, command, acpProtocol: 1 }
      : { available: false, version: null, command, reason: 'agy did not report an exact semantic version' }
  } catch (error) {
    value = { available: false, version: null, command, reason: clean(error?.stderr || error?.message || error) || 'agy is not installed' }
  }
  if (useCache) cached = { at: now(), value }
  return value
}

// `agy login --status` exits 0 only when agy holds a stored Google sign-in. The bridge
// uses this to decide whether ACP `authenticate` with oauth-personal is safe: with a
// stored login it returns at once (observed 2026-12-16, tier "Antigravity Starter
// Quota"); without one it starts an interactive browser flow, which a host nobody is
// sitting at must never trigger. The login itself is never read by the bridge.
let loginCached = null
export function probeAntigravityLogin({ command = 'agy', execFile = execFileSync, env = process.env, maxAgeMs = 30_000, now = Date.now } = {}) {
  const useCache = command === 'agy' && execFile === execFileSync
  if (useCache && loginCached && now() - loginCached.at < maxAgeMs) return loginCached.value
  let value
  try {
    execFile(command, ['login', '--status'], { encoding: 'utf8', env, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] })
    value = true
  } catch { value = false }
  if (useCache) loginCached = { at: now(), value }
  return value
}
