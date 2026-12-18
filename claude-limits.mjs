// claude-limits.mjs — room copy for Claude subscription limits and API retries.
//
// Pure formatters (no SDK import) so the wording is unit-tested. The inputs are
// the Agent SDK's SDKRateLimitInfo and SDKAPIRetryMessage shapes; nothing here
// forwards raw provider error text into the room.

const LIMIT_LABEL = {
  five_hour: '5-hour limit',
  seven_day: 'weekly limit',
  seven_day_opus: 'weekly Opus limit',
  seven_day_sonnet: 'weekly Sonnet limit',
  seven_day_overage_included: 'weekly limit',
  overage: 'extra usage',
}

const resetText = (epoch, now = Date.now()) => {
  const n = Number(epoch)
  if (!Number.isFinite(n) || n <= 0) return ''
  const ms = n < 1e12 ? n * 1000 : n
  const mins = Math.round((ms - now) / 60000)
  if (mins <= 0) return 'resets now'
  if (mins < 60) return `resets in ${mins}m`
  const h = Math.floor(mins / 60)
  if (h < 48) return `resets in ${h}h${mins % 60 ? ` ${mins % 60}m` : ''}`
  return `resets in ${Math.round(h / 24)}d`
}

const pct = (u) => {
  const n = Number(u)
  if (!Number.isFinite(n)) return ''
  return `${Math.round(n <= 1 ? n * 100 : n)}% used`
}

// The live SDK shape carries utilization per window under `unifiedWindows`
// (2026-12-16), not at the top level; read the binding window from there.
const utilizationOf = (info) => info.utilization ?? info.unifiedWindows?.[info.rateLimitType]?.utilization

// One line for the room when the limit state is worth mentioning (warning or rejected).
export function claudeRateLimitLine(info, now = Date.now()) {
  if (!info || typeof info !== 'object') return null
  const label = LIMIT_LABEL[info.rateLimitType] || 'usage limit'
  const detail = [pct(utilizationOf(info)), resetText(info.resetsAt, now)].filter(Boolean).join(' · ')
  if (info.status === 'rejected') {
    const overage = info.isUsingOverage || info.overageInUse ? ' · now using extra usage' : ''
    return `Claude ${label} reached${detail ? ` · ${detail}` : ''}${overage}`
  }
  if (info.status === 'allowed_warning') return `Claude ${label} nearly reached${detail ? ` · ${detail}` : ''}`
  return null
}

// Full status for /usage and /credits (any status, including allowed).
export function claudeRateLimitReport(info, now = Date.now()) {
  if (!info || typeof info !== 'object') return 'Claude plan limits · no rate-limit report from Claude yet this session (it arrives with the first model response)'
  const label = LIMIT_LABEL[info.rateLimitType] || 'usage limit'
  const state = info.status === 'rejected' ? 'reached' : info.status === 'allowed_warning' ? 'nearly reached' : 'ok'
  const parts = [`Claude ${label} · ${state}`, pct(utilizationOf(info)), resetText(info.resetsAt, now)]
  if (info.isUsingOverage || info.overageInUse) parts.push('using extra usage')
  else if (info.overageStatus === 'rejected') parts.push('extra usage unavailable')
  return parts.filter(Boolean).join(' · ')
}

// Transient active-status text while the SDK retries a failed API request.
export function claudeApiRetryStatus(m) {
  const status = m?.error_status
  const why = status === 529 ? 'API overloaded'
    : status === 429 ? 'rate limited'
    : status >= 500 ? `API error ${status}`
    : m?.no_response ? 'no response from the API'
    : status == null ? 'connection problem'
    : `API error ${status}`
  const attempt = Number(m?.attempt) || 1
  const max = Number(m?.max_retries) || null
  const delay = Number(m?.retry_delay_ms)
  const wait = Number.isFinite(delay) && delay > 0 ? ` in ${Math.max(1, Math.round(delay / 1000))}s` : ''
  return `${why} · retrying${wait} (attempt ${attempt}${max ? `/${max}` : ''})`
}
