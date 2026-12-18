// Codex Code-room command policy.
//
// This is intentionally NOT a transcription of the interactive `codex` TUI
// palette. The current App Server schema has no slash-command catalog
// endpoint. Keep only a command which the room can actually execute, and keep
// bridge-wide controls in bridge.mjs where their shared state semantics live.

import { fmtReset } from './plan-meters.mjs'

/**
 * Commands surfaced from the Codex runtime's system catalog.
 *
 * /compact is bridge-executed today: bridge.mjs clears the native Codex context
 * and carries a bounded room recap into the next fresh thread. App Server also
 * exposes thread/compact/start, but the bridge path is the supported
 * cross-transport implementation, including exec fallback and the room's
 * durable recap semantics.
 */
export const CODEX_COMMAND_CATALOG = Object.freeze([])

/**
 * Evidence-backed command matrix for the installed Codex CLI.
 * `surface` means what thinkpool intentionally advertises; it is not a claim
 * that an interactive terminal palette command works through App Server.
 */
export const CODEX_COMMAND_MATRIX = Object.freeze([
  Object.freeze({ name: '/compact', surface: true, runtime: 'native', api: 'thread/compact/start', reason: 'Native App Server compaction; bounded-recap reset remains the exec fallback.' }),
  Object.freeze({ name: '/model', surface: true, runtime: 'bridge', api: 'model/list', reason: 'Shared picker owns the model argument.' }),
  Object.freeze({ name: '/clear', surface: true, runtime: 'bridge', api: null, reason: 'Shared reset clears visible lane history and starts a fresh native thread.' }),
  Object.freeze({ name: '/usage', surface: true, runtime: 'bridge+native', api: 'account/usage/read + account/rateLimits/read', reason: 'Reports lane usage plus redacted provider totals and limits.' }),
  Object.freeze({ name: '/credits', surface: true, runtime: 'native', api: 'account/rateLimits/read', reason: 'Reports balance/availability only; never account identity.' }),
  Object.freeze({ name: '/fast', surface: true, runtime: 'bridge+native', api: 'thread/start + turn/start serviceTier', reason: 'Shared speed control owns the per-lane service tier without changing global Codex config.' }),
  Object.freeze({ name: '/review', surface: true, runtime: 'native', api: 'review/start', reason: 'Ordinary lanes only; Flow and reviewer structural restrictions win.' }),
])

/**
 * Explicit exclusions: present in an interactive CLI or App Server protocol,
 * but not safe/meaningful Code-room commands. Never add these by inference.
 */
export const CODEX_COMMAND_EXCLUSIONS = Object.freeze([
  'profile-global configuration, skills, plugins, marketplaces, and experimental features',
  'updates, diagnostics/feedback upload, and external-agent import',
  'credentials, login/logout, identity, and account mutation',
  'thread archive/delete/fork/name/goal/rollback and hidden-agent controls',
  'MCP OAuth, filesystem, shell, and interactive command-exec protocol methods',
  'detached review and review from Flow/reviewer lanes, because visible structural restrictions win',
])

export function isCodexCompactCommand(text) {
  return /^\s*\/compact\s*$/i.test(String(text || ''))
}

export function codexReviewTarget(text) {
  const body = String(text || '').replace(/^\s*\/review\b/i, '').trim()
  if (!body) return { type: 'uncommittedChanges' }
  const base = body.match(/^base\s*:\s*(\S+)$/i)
  if (base) return { type: 'baseBranch', branch: base[1] }
  const commit = body.match(/^commit\s*:\s*([a-f0-9]{7,64})$/i)
  if (commit) return { type: 'commit', sha: commit[1] }
  return { type: 'custom', instructions: body }
}

const pct = (value) => Number.isFinite(Number(value)) ? `${Math.round(Number(value))}%` : null
// App Server stamps resetsAt in epoch seconds; render it in LOCAL time the way the Claude
// plan meters do (fmtReset: HH:MM, weekday-qualified past ~20h, null once it's in the past).
const reset = (value, now) => {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return null
  return fmtReset(new Date(n < 1e12 ? n * 1000 : n).toISOString(), now)
}
// Codex's two windows are a ~5-hour session cap and a weekly cap. Name them so the line
// reads like the Claude one ("5h … week …") instead of "primary/secondary"; fall back to
// the raw names when the snapshot carries no window length.
const windowLabel = (node, fallback) => {
  const mins = Number(node?.windowDurationMins ?? node?.window_duration_mins ?? node?.windowMinutes)
  if (!Number.isFinite(mins) || mins <= 0) return fallback
  if (mins <= 6 * 60) return '5h'
  if (mins >= 7 * 24 * 60 - 60) return 'week'
  return `${Math.round(mins / 60)}h`
}

export function codexLimitReportLine(snapshot, now = new Date()) {
  const limits = snapshot?.rateLimits || null
  if (!limits) return 'Codex provider limits unavailable'
  const parts = []
  for (const [key, fallback] of [['primary', 'primary'], ['secondary', 'secondary']]) {
    const node = limits[key]
    if (node?.usedPercent == null) continue
    const at = reset(node.resetsAt, now)
    parts.push(`${windowLabel(node, fallback)} ${pct(node.usedPercent)}${at ? ` · resets ${at}` : ''}`)
  }
  const plan = typeof (limits.planType ?? limits.plan_type) === 'string' ? ` · plan ${limits.planType ?? limits.plan_type}` : ''
  return parts.length ? `Codex limits · ${parts.join(' · ')}${plan}` : 'Codex provider limits unavailable'
}

export function codexCreditsReportLine(snapshot) {
  const credits = snapshot?.rateLimits?.credits
  if (!credits) return 'Codex credits unavailable for this account'
  if (credits.unlimited) return 'Codex credits · unlimited'
  if (credits.balance != null) return `Codex credits · balance ${String(credits.balance)}`
  return `Codex credits · ${credits.hasCredits ? 'available' : 'none available'}`
}

export function codexAccountUsageLine(snapshot) {
  const total = snapshot?.summary?.lifetimeTokens
  return Number.isFinite(Number(total)) ? `Codex account usage · ${Number(total).toLocaleString('en-US')} lifetime tokens` : null
}
