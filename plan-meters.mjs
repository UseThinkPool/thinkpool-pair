/* Plan / rate-limit meters for the /usage report.
 *
 * WHERE THE NUMBERS COME FROM. Claude Code itself. Every model response carries an
 * SDK `rate_limit_event` whose `rate_limit_info` includes `unifiedWindows`
 * ({ five_hour: { utilization, resetsAt }, seven_day: { … } }), the same server
 * numbers the CLI's own /usage screen shows. claude-session.mjs keeps the latest
 * snapshot; this module only formats it.
 *
 * NEVER TOUCH THE LOGIN. This module used to read the Claude Code OAuth access token
 * from the macOS keychain or the Linux credentials file and call Anthropic's OAuth
 * usage endpoint with it.
 * Anthropic's Claude Code terms say developers "may not collect, store, or intermediate
 * Claude.ai credentials or session tokens", so the bridge no longer reads that token
 * anywhere. bridge/no-claude-credential-reads.test.mjs pins this.
 *
 * DEGRADE HONESTLY. No snapshot yet, an unknown shape, or a reset already in the past
 * yields null / a dropped clause. A stale or invented meter is worse than no meter.
 */

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

// A reset renders in LOCAL time. Beyond ~20h out (the weekly meter) a bare HH:MM is
// ambiguous, so it carries a weekday. Returns null for an unparseable timestamp OR one
// already in the past — a past reset means the snapshot is stale, and printing "resets
// 10:10" when 10:10 has been and gone is precisely the lie we refuse to tell.
export function fmtReset (iso, now) {
  const t = new Date(iso).getTime()
  if (!Number.isFinite(t) || t <= now.getTime()) return null
  // ROUND to the nearest minute, don't floor: the server stamps resets with sub-second
  // jitter around the true boundary, and flooring made the meter flicker a minute.
  const d = new Date(Math.round(t / 60000) * 60000)
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  return (t - now.getTime()) > 20 * 3600 * 1000 ? `${DAYS[d.getDay()]} ${hhmm}` : hhmm
}

const fmtIn = (ms) => {
  const m = Math.max(0, Math.round(ms / 60000))
  return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m` : `${m}m`
}

// SDK utilization is a 0..1 fraction (live 2026-12-16: 0.78). Older shapes used 0..100.
const toPct = (u) => {
  const n = Number(u)
  if (u == null || !Number.isFinite(n) || n < 0) return null
  return Math.min(100, Math.round(n <= 1 ? n * 100 : n))
}

// SDK resetsAt is epoch seconds; tolerate milliseconds.
const epochMs = (v) => {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return null
  return n < 1e12 ? n * 1000 : n
}

const WINDOWS = [
  ['five_hour', '5h', true],
  ['seven_day', 'week', false],
  ['seven_day_opus', 'week Opus', false],
  ['seven_day_sonnet', 'week Sonnet', false],
]

// SDK rate_limit_info → "plan · 5h: 78% · resets 23:00 (1h04m) · week: 18% · resets Tue 11:00"
// (the exact grammar src/pages/code/control-lines.js parsePlanMeters renders as bars).
// Returns null when nothing truthful can be said.
export function planLineFromRateLimit (info, now = new Date()) {
  if (!info || typeof info !== 'object') return null
  const windows = info.unifiedWindows && typeof info.unifiedWindows === 'object' ? { ...info.unifiedWindows } : {}
  // The top-level window is the binding one; fold it in when unifiedWindows lacks it.
  if (info.rateLimitType && !windows[info.rateLimitType] && info.utilization != null) {
    windows[info.rateLimitType] = { utilization: info.utilization, resetsAt: info.resetsAt }
  }
  const parts = []
  for (const [key, label, withRelative] of WINDOWS) {
    const w = windows[key]
    const pct = toPct(w?.utilization)
    if (pct == null) continue
    const ms = epochMs(w.resetsAt)
    const at = ms ? fmtReset(new Date(ms).toISOString(), now) : null
    if (!at) { parts.push(`${label}: ${pct}%`); continue }
    parts.push(`${label}: ${pct}% · resets ${at}${withRelative ? ` (${fmtIn(ms - now.getTime())})` : ''}`)
  }
  if (!parts.length) return null
  if (info.isUsingOverage || info.overageInUse) parts.push('using extra usage')
  // The snapshot is as fresh as the lane's last model response. Say so when it is old.
  const age = Number.isFinite(info.at) ? now.getTime() - info.at : 0
  if (age > 10 * 60 * 1000) parts.push(`as of ${fmtIn(age)} ago`)
  return `plan · ${parts.join(' · ')}`
}
