import os from 'node:os'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'

const MIB = 1024 * 1024
const DEFAULT_BLOCK_PERCENT = 8
const DEFAULT_RELEASE_PERCENT = 12
const DEFAULT_BLOCK_BYTES = 512 * MIB
const DEFAULT_RELEASE_BYTES = 1024 * MIB

function finiteNumber(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

export function parseMacMemoryPressure(output) {
  const match = String(output || '').match(/System-wide memory free percentage:\s*([0-9]+(?:\.[0-9]+)?)%/i)
  return match ? Number(match[1]) : null
}

export function parseLinuxMemAvailable(output) {
  const text = String(output || '')
  const available = text.match(/^MemAvailable:\s*(\d+)\s*kB\s*$/mi)
  const total = text.match(/^MemTotal:\s*(\d+)\s*kB\s*$/mi)
  if (!available || !total) return null
  return { availableBytes: Number(available[1]) * 1024, totalBytes: Number(total[1]) * 1024, source: 'proc-meminfo' }
}

export function memoryDecision(snapshot, { blocked = false, env = process.env } = {}) {
  if (env.TP_MEMORY_GUARD_OFF === '1') return { ok: true, blocked: false, source: 'disabled' }
  if (!snapshot) return { ok: true, blocked: false, source: 'unavailable' }

  const blockPercent = Math.max(1, finiteNumber(env.TP_MEMORY_BLOCK_PERCENT, DEFAULT_BLOCK_PERCENT))
  const releasePercent = Math.max(blockPercent + 1, finiteNumber(env.TP_MEMORY_RELEASE_PERCENT, DEFAULT_RELEASE_PERCENT))
  const blockBytes = Math.max(64 * MIB, finiteNumber(env.TP_MEMORY_BLOCK_MIB, DEFAULT_BLOCK_BYTES / MIB) * MIB)
  const releaseBytes = Math.max(blockBytes + MIB, finiteNumber(env.TP_MEMORY_RELEASE_MIB, DEFAULT_RELEASE_BYTES / MIB) * MIB)
  const availableBytes = Number.isFinite(snapshot.availableBytes) ? snapshot.availableBytes : null
  const totalBytes = Number.isFinite(snapshot.totalBytes) && snapshot.totalBytes > 0 ? snapshot.totalBytes : null
  const availablePercent = Number.isFinite(snapshot.availablePercent)
    ? snapshot.availablePercent
    : (availableBytes != null && totalBytes ? (availableBytes / totalBytes) * 100 : null)

  // macOS' memory_pressure percentage already accounts for reclaimable/compressed
  // memory. Generic os.freemem() does not, so a healthy Mac can look ~97% full.
  // Other platforms need BOTH a low ratio and a low absolute reserve to avoid
  // rejecting large-memory hosts merely because their page cache is busy.
  const pressureSignal = snapshot.source === 'macos-memory-pressure'
  const shouldBlock = pressureSignal
    ? availablePercent != null && availablePercent <= blockPercent
    : availablePercent != null && availableBytes != null && availablePercent <= blockPercent && availableBytes <= blockBytes
  const recovered = pressureSignal
    ? availablePercent != null && availablePercent >= releasePercent
    : availablePercent != null && availableBytes != null && (availablePercent >= releasePercent || availableBytes >= releaseBytes)
  const nextBlocked = blocked ? !recovered : shouldBlock

  return {
    ok: !nextBlocked,
    blocked: nextBlocked,
    source: snapshot.source || 'unknown',
    availablePercent,
    availableBytes,
    blockPercent,
    releasePercent,
  }
}

export function createHostMemoryGuard({
  platform = process.platform,
  env = process.env,
  execFile = execFileSync,
  readFile = fs.readFileSync,
  freeMemory = os.freemem,
  totalMemory = os.totalmem,
  now = Date.now,
  cacheMs = 5000,
} = {}) {
  let cached = null
  let cachedAt = 0
  let blocked = false

  const sample = () => {
    if (platform === 'darwin') {
      try {
        const output = execFile('/usr/bin/memory_pressure', ['-Q'], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] })
        const availablePercent = parseMacMemoryPressure(output)
        if (availablePercent != null) return { availablePercent, source: 'macos-memory-pressure' }
      } catch { /* fall through to a portable snapshot */ }
    } else if (platform === 'linux') {
      try {
        const parsed = parseLinuxMemAvailable(readFile('/proc/meminfo', 'utf8'))
        if (parsed) return parsed
      } catch { /* fall through to a portable snapshot */ }
    }
    try {
      return { availableBytes: freeMemory(), totalBytes: totalMemory(), source: 'os-freemem' }
    } catch { return null }
  }

  return function admitHostMemory(activity = 'start new work') {
    const at = now()
    if (!cached || at - cachedAt >= cacheMs) {
      const decision = memoryDecision(sample(), { blocked, env })
      blocked = decision.blocked
      cached = decision
      cachedAt = at
    }
    if (cached.ok) return cached
    const pct = cached.availablePercent == null ? 'critically low' : `${Math.round(cached.availablePercent)}% available`
    return {
      ...cached,
      reason: `Host memory is critically low (${pct}). thinkpool did not ${activity}. Existing lanes stay connected; close a lane or free memory, then retry.`,
    }
  }
}

export const hostMemoryAdmission = createHostMemoryGuard()
