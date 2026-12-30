// provider-usage.mjs — read-only provider usage readers for the /code usage bar.
//
// Every reader is async (a blocking exec would stall the account supervisor's
// heartbeat) and every dependency (fetch, exec, clock, per-provider readers) is
// injectable for behaviour tests. The reply carries numbers, labels, epoch-ms
// reset times, a read time and a state only: never a key, base URL, email,
// account id or raw provider error.
//
// States are deliberately distinct:
//   ok          — a reading was produced
//   signed_out  — the runtime's own CLI says it is not signed in
//   no_reading  — signed in / readable, but the provider returned no meter
//   unavailable — timeout, transport error, malformed body or 429
//   unsupported — a BYOK provider thinkpool does not read
//
// NEVER TOUCH THE CLAUDE LOGIN. The live Claude reading comes from Claude Code
// itself: the bridge starts it with no prompt, asks the SDK for the /usage data
// and closes it. No turn runs and no plan usage is spent. When Claude Code has no
// plan limits to give (a long-lived token, an API key, signed out), the card falls
// back to the SDK rate_limit_event snapshots captured by room children on the
// built-in Anthropic provider. A Claude lane running on a BYOK key never feeds this
// card, and the bridge never reads the Claude login or keychain.

import { HERMES_VERSION, hermesUsesGateway } from './hermes-probe.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile as execFileCallback } from 'node:child_process'
import { promisify } from 'node:util'
import { CodexAppServerClient, MIN_CODEX_APP_SERVER_VERSION } from './codex-app-server.mjs'
import { BUILTIN_ID, announceProviders, isLoopbackHost, loadProviders, providerGroup } from './providers.mjs'
import { agentVisibilityStates } from './agent-visibility.mjs'
import { installedAgentCommands } from './agent-detect.mjs'

const execFileAsync = promisify(execFileCallback)

export const PROVIDER_USAGE_TIMEOUT_MS = 6000
export const PROVIDER_USAGE_CACHE_MS = 60_000
// `agy` is a 330 MB program that also renews its login: after hours idle its two
// commands together ran past the shared 6 s limit (2026-12-23). It gets longer,
// and an answer never waits for it past the grace: it goes out as `pending` and
// the page asks again. Grace stays below the page's 9 s request timeout.
export const AGY_USAGE_TIMEOUT_MS = 20_000
export const PROVIDER_USAGE_GRACE_MS = 4000
// Below PROVIDER_USAGE_TIMEOUT_MS so a slow Claude Code still leaves the saved reading.
const CLAUDE_LIVE_TIMEOUT_MS = 5000
export const PROVIDER_USAGE_STATES = Object.freeze({
  OK: 'ok',
  SIGNED_OUT: 'signed_out',
  NO_READING: 'no_reading',
  UNAVAILABLE: 'unavailable',
  UNSUPPORTED: 'unsupported',
})

const RUNTIME_ORDER = ['claude', 'codex', 'agy', 'thinkpool']
const ENTRY_KIND = Object.freeze({ RUNTIME: 'runtime', BYOK: 'byok' })
const RUNTIME_META = Object.freeze({
  claude: { id: 'claude', kind: ENTRY_KIND.RUNTIME, runtime: 'claude', name: 'Claude Code', sub: 'Anthropic' },
  codex: { id: 'codex', kind: ENTRY_KIND.RUNTIME, runtime: 'codex', name: 'Codex', sub: 'OpenAI' },
  agy: { id: 'antigravity', kind: ENTRY_KIND.RUNTIME, runtime: 'antigravity', name: 'Antigravity', sub: 'Google' },
  thinkpool: { id: 'hermes', kind: ENTRY_KIND.RUNTIME, runtime: 'hermes', name: 'Hermes', sub: 'Nous Portal' },
})

const CLAUDE_WINDOWS = [
  ['five_hour', '5h'],
  ['seven_day', 'week'],
  ['seven_day_opus', 'week Opus'],
  ['seven_day_sonnet', 'week Sonnet'],
]

const HERMES_BALANCE_LABELS = ['Total usable', 'Subscription credits', 'Top-up credits', 'Rollover']
const HERMES_BALANCE_SCRIPT = `
import json, re
try:
    from agent.account_usage import build_credits_view
    view = build_credits_view(markdown=True)
except Exception:
    print("__TP_USAGE__" + json.dumps({"ok": False}))
    raise SystemExit(0)
if view is None or not getattr(view, "logged_in", False):
    print("__TP_USAGE__" + json.dumps({"ok": True, "logged_in": False}))
    raise SystemExit(0)
balance = re.compile(r"^(Subscription credits|Top-up credits|Total usable|Rollover):\\s*\\$([0-9][0-9,]*(?:\\.[0-9]{2})?)$")
balances = {}
for line in list(getattr(view, "balance_lines", []) or []):
    match = balance.fullmatch(str(line).strip())
    if match:
        try:
            balances[match.group(1)] = float(match.group(2).replace(",", ""))
        except Exception:
            pass
print("__TP_USAGE__" + json.dumps({"ok": True, "logged_in": True, "balances": balances}))
`.trim()

const finite = (value) => {
  if (value == null || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

const clampPct = (value) => Math.max(0, Math.min(100, Math.round(value)))
const round2 = (value) => Math.round(value * 100) / 100

export function epochMs(value) {
  if (value == null || value === '') return null
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null
    return value < 1e12 ? value * 1000 : value
  }
  const text = String(value).trim()
  if (!text) return null
  if (/^\d+(?:\.\d+)?$/.test(text)) return epochMs(Number(text))
  const parsed = Date.parse(text)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

const cleanExecText = (value) => {
  if (typeof value === 'string') return value
  if (value && typeof value.stdout === 'string') return value.stdout
  return String(value || '')
}

const execFailureIsTimeout = (error) => !!(
  error && (error.timedOut || error.killed || error.signal || error.code === 'ETIMEDOUT')
)

// Only a normal non-zero exit from a status command means "signed out".
// ENOENT, EACCES, a spawn error or a timeout is unavailable, never signed out.
const execNormalNonZeroExit = (error) => Boolean(
  error
  && typeof error.code === 'number'
  && error.code !== 0
  && !error.killed
  && !error.signal
)

function withTimeout(promise, ms, label = 'timeout') {
  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(label)
      error.code = 'ETIMEDOUT'
      reject(error)
    }, Math.max(1, ms))
  })
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer) })
}

// ── Claude ──────────────────────────────────────────────────────────────────

// SDK rate_limit_event utilization is always a 0..1 fraction (live 2026-12-16:
// 0.78). A reading slightly over the limit (1.02) means 100%, not 1%; never
// infer a percent scale from a value just above 1.
export function claudeUsedPct(utilization) {
  const n = finite(utilization)
  if (n == null || n < 0) return null
  return clampPct(n * 100)
}

function windowsFromRateLimitInfo(raw) {
  if (!raw || typeof raw !== 'object') return []
  const windows = raw.unifiedWindows && typeof raw.unifiedWindows === 'object' ? { ...raw.unifiedWindows } : {}
  if (raw.rateLimitType && !windows[raw.rateLimitType] && raw.utilization != null) {
    windows[raw.rateLimitType] = { utilization: raw.utilization, resetsAt: raw.resetsAt }
  }
  const out = []
  for (const [key, label] of CLAUDE_WINDOWS) {
    const node = windows[key]
    const usedPct = claudeUsedPct(node && node.utilization)
    if (usedPct == null) continue
    const resetsAt = epochMs(node && node.resetsAt)
    out.push({ label, usedPct, ...(resetsAt != null ? { resetsAt } : {}) })
  }
  return out
}

// Accepts either a raw SDK rate_limit_info or an already-normalized snapshot
// ({ at, windows }) and returns the persisted shape: numbers and a time only.
export function sanitizeClaudeSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null
  const at = finite(raw.at)
  if (at == null || at <= 0) return null
  let windows = []
  if (Array.isArray(raw.windows)) {
    for (const win of raw.windows) {
      if (!win || typeof win !== 'object') continue
      const usedPct = finite(win.usedPct)
      if (usedPct == null) continue
      const label = String(win.label || '').slice(0, 24)
      if (!label) continue
      const resetsAt = epochMs(win.resetsAt)
      windows.push({ label, usedPct: clampPct(usedPct), ...(resetsAt != null ? { resetsAt } : {}) })
    }
  } else {
    windows = windowsFromRateLimitInfo(raw)
  }
  return windows.length ? { at, windows } : null
}

// SDK get_usage reports 0..100 percentages and ISO reset times, unlike
// rate_limit_event's 0..1 fractions, so it needs its own reader.
export function claudeWindowsFromUsage(usage) {
  const limits = usage && usage.rate_limits_available === true ? usage.rate_limits : null
  if (!limits || typeof limits !== 'object') return []
  const out = []
  for (const [key, label] of CLAUDE_WINDOWS) {
    const pct = finite(limits[key]?.utilization)
    if (pct == null || pct < 0) continue
    const resetsAt = epochMs(limits[key].resets_at)
    out.push({ label, usedPct: clampPct(pct), ...(resetsAt != null ? { resetsAt } : {}) })
  }
  return out
}

// A Claude sign-in kept only for reading usage. A long-lived setup token cannot
// report plan limits, so a host that runs lanes on one can sign in here as well.
export function claudeUsageEnv(env = process.env) {
  const out = {}
  // The person's own plan only: never a BYOK endpoint, key, or a parent session.
  for (const [key, value] of Object.entries(env)) {
    if (/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE$)/.test(key)) continue
    out[key] = value
  }
  const dir = path.join(env.TP_PAIR_ROOT || path.join(os.homedir(), '.thinkpool-pair'), 'claude-usage')
  if (fs.existsSync(path.join(dir, '.claude.json'))) out.CLAUDE_CONFIG_DIR = dir
  return out
}

const loadClaudeQuery = async () => (await import('@anthropic-ai/claude-agent-sdk')).query

// Returns { at, windows } or null; never throws, never outlives timeoutMs.
export async function readClaudeUsageLive({ env = process.env, timeoutMs = CLAUDE_LIVE_TIMEOUT_MS, now = () => Date.now(), loadQuery = loadClaudeQuery } = {}) {
  const abortController = new AbortController()
  let session = null
  let endInput = () => {}
  const inputOpen = new Promise((resolve) => { endInput = resolve })
  try {
    return await withTimeout((async () => {
      const query = await loadQuery()
      if (abortController.signal.aborted) return null
      session = query({
        // Held open and never yields: a control request needs a live session, not a turn.
        prompt: (async function * () { await inputOpen; yield * [] })(),
        options: {
          cwd: os.tmpdir(),
          env: claudeUsageEnv(env),
          settingSources: [],
          strictMcpConfig: true,
          mcpServers: {},
          tools: [],
          persistSession: false,
          abortController,
        },
      })
      // Drain so a process failure surfaces here instead of as an unhandled rejection.
      void (async () => { try { for await (const _ of session) { /* no turn runs */ } } catch { /* reported by the request */ } })()
      const usage = await session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })
      return sanitizeClaudeSnapshot({ at: now(), windows: claudeWindowsFromUsage(usage) })
    })(), timeoutMs, 'claude usage timed out')
  } catch { return null } finally {
    endInput()
    try { session?.close?.() } catch { /* already gone */ }
    abortController.abort()
  }
}

export function pickFreshestClaudeSnapshot(snapshots) {
  let best = null
  for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
    const clean = sanitizeClaudeSnapshot(snapshot)
    if (!clean) continue
    if (!best || clean.at > best.at) best = clean
  }
  return best
}

// The child-side event push: built-in Anthropic Claude lanes only, sanitized to
// numbers + time before it leaves the child.
export function claudeSnapshotForPush(runtime, provider, info) {
  if (runtime !== 'claude') return null
  if (provider && provider !== BUILTIN_ID) return null
  const snapshot = sanitizeClaudeSnapshot(info)
  return snapshot ? { t: 'usage-claude-snapshot', snapshot } : null
}

// A room child only feeds the Claude card from lanes on the built-in Anthropic
// provider. A Claude lane on a BYOK provider never contributes.
export function builtinClaudeSnapshots(entries) {
  const out = []
  for (const entry of entries || []) {
    if (!entry || entry.runtime !== 'claude') continue
    const provider = entry.provider || null
    if (provider && provider !== BUILTIN_ID) continue
    const snapshot = sanitizeClaudeSnapshot(entry.session?.rateLimit)
    if (snapshot) out.push(snapshot)
  }
  return out
}

function claudeStorePath(env = process.env) {
  return path.join(env.TP_PAIR_ROOT || path.join(os.homedir(), '.thinkpool-pair'), 'provider-usage-claude.json')
}

export function loadClaudeSnapshot(file = claudeStorePath()) {
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    const snapshot = sanitizeClaudeSnapshot(saved)
    return snapshot
  } catch { return null }
}

export function saveClaudeSnapshot(snapshot, file = claudeStorePath()) {
  const clean = sanitizeClaudeSnapshot(snapshot)
  if (!clean) return false
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const temp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(temp, `${JSON.stringify(clean)}\n`, { mode: 0o600 })
    fs.renameSync(temp, file)
    try { fs.chmodSync(file, 0o600) } catch { /* best effort */ }
    return true
  } catch { return false }
}

export function storeClaudeSnapshotIfNewer(snapshot, file = claudeStorePath()) {
  const clean = sanitizeClaudeSnapshot(snapshot)
  if (!clean) return false
  const stored = loadClaudeSnapshot(file)
  if (stored && stored.at >= clean.at) return false
  return saveClaudeSnapshot(clean, file)
}

export function claudeWindowsAt(snapshot, nowMs) {
  const clean = sanitizeClaudeSnapshot(snapshot)
  if (!clean) return []
  return clean.windows.filter((win) => win.resetsAt == null || win.resetsAt > nowMs)
}

// ── Codex ───────────────────────────────────────────────────────────────────

function codexWindowMinutes(node) {
  const mins = finite(node?.windowDurationMins ?? node?.window_duration_mins ?? node?.windowMinutes ?? node?.window_minutes)
  return mins != null && mins > 0 ? mins : null
}

// Duration label, never the primary/secondary position.
export function codexWindowLabel(mins) {
  if (mins == null) return 'limit'
  if (mins <= 6 * 60) return '5h'
  if (mins >= 7 * 24 * 60 - 60) return 'week'
  return `${Math.round(mins / 60)}h`
}

export function codexWindowsFromSnapshot(snapshot, nowMs) {
  if (!snapshot || typeof snapshot !== 'object') return []
  const limits = snapshot.rateLimits && typeof snapshot.rateLimits === 'object'
    ? snapshot.rateLimits
    : snapshot
  const windows = []
  for (const node of Object.values(limits)) {
    if (!node || typeof node !== 'object') continue
    const used = finite(node.usedPercent ?? node.used_percent)
    if (used == null) continue
    const resetsAt = epochMs(node.resetsAt ?? node.resets_at)
    if (resetsAt != null && resetsAt <= nowMs) continue
    const mins = codexWindowMinutes(node)
    windows.push({
      mins,
      label: codexWindowLabel(mins),
      usedPct: clampPct(used),
      ...(resetsAt != null ? { resetsAt } : {}),
    })
  }
  windows.sort((a, b) => (a.mins ?? Number.POSITIVE_INFINITY) - (b.mins ?? Number.POSITIVE_INFINITY))
  return windows.map(({ label, usedPct, resetsAt }) => ({ label, usedPct, ...(resetsAt != null ? { resetsAt } : {}) }))
}

async function defaultCodexLoginStatus({ env = process.env, timeoutMs = PROVIDER_USAGE_TIMEOUT_MS, exec = execFileAsync } = {}) {
  try {
    await exec('codex', ['login', 'status'], { encoding: 'utf8', timeout: Math.min(2500, timeoutMs), env })
    return true
  } catch (error) {
    if (execNormalNonZeroExit(error)) return false
    throw error
  }
}

const parseCodexVersion = (raw) => {
  const match = String(raw || '').match(/(?:codex-cli\s+)?(\d+)\.(\d+)\.(\d+)/i)
  return match ? match.slice(1, 4).map(Number) : null
}
const codexVersionAtLeast = (actual, minimum) => {
  for (let i = 0; i < 3; i += 1) {
    if (actual[i] > minimum[i]) return true
    if (actual[i] < minimum[i]) return false
  }
  return true
}

async function defaultCodexLimits({ env = process.env, cwd = process.cwd(), timeoutMs = PROVIDER_USAGE_TIMEOUT_MS, exec = execFileAsync } = {}) {
  const setting = String(env?.TP_CODEX_APP_SERVER || '').trim().toLowerCase()
  if (['0', 'false', 'off'].includes(setting)) throw new Error('codex app-server is disabled')
  if (setting && !['1', 'true', 'on'].includes(setting)) throw new Error('codex app-server setting is invalid')
  let versionOut
  try {
    versionOut = cleanExecText(await exec('codex', ['--version'], { encoding: 'utf8', timeout: Math.min(2000, timeoutMs), env }))
  } catch { throw new Error('codex version unavailable') }
  const version = parseCodexVersion(versionOut)
  if (!version || !codexVersionAtLeast(version, MIN_CODEX_APP_SERVER_VERSION)) throw new Error('codex app-server is unavailable')
  const client = new CodexAppServerClient({
    cwd,
    env,
    initializeTimeoutMs: Math.min(2500, timeoutMs),
    controlTimeoutMs: Math.min(3000, timeoutMs),
    threadTimeoutMs: Math.min(3000, timeoutMs),
  })
  try {
    await client.start()
    return await client.accountRateLimits()
  } finally {
    try { client.end() } catch { /* already closed */ }
  }
}

// ── Antigravity ─────────────────────────────────────────────────────────────

export function antigravityWindowLabel(window) {
  let raw = window
  if (raw && typeof raw === 'object') raw = raw.type ?? raw.name ?? raw.kind ?? raw.unit ?? null
  if (typeof raw === 'string' && raw.trim()) {
    const text = raw.trim().toLowerCase()
    if (/week|7\s*d|168\s*h/.test(text)) return 'week'
    if (/5\s*h|5\s*hour|five\s*hour|session/.test(text)) return '5h'
    if (/daily|day|24\s*h/.test(text)) return 'day'
    if (/month/.test(text)) return 'month'
    return raw.trim().slice(0, 16)
  }
  const seconds = finite(window?.seconds ?? window?.duration_seconds ?? (typeof window === 'number' ? window : null))
  const minutes = finite(window?.minutes ?? window?.duration_minutes) ?? (seconds != null ? seconds / 60 : null)
  if (minutes != null && minutes > 0) {
    if (minutes <= 6 * 60) return '5h'
    if (minutes >= 7 * 24 * 60 - 60) return 'week'
    if (Math.abs(minutes - 24 * 60) < 60) return 'day'
    return `${Math.round(minutes / 60)}h`
  }
  return 'week'
}

const AGY_LABEL_ORDER = ['5h', 'day', 'week', 'month']

export function antigravityWindowsFromUsage(payload, nowMs) {
  if (!payload || typeof payload !== 'object') return []
  const data = payload.data && typeof payload.data === 'object'
    ? payload.data
    : (payload.command && typeof payload.command === 'object' && payload.command.data && typeof payload.command.data === 'object'
      ? payload.command.data
      : payload)
  const groups = Array.isArray(data.groups) ? data.groups : []
  const byLabel = new Map()
  for (const group of groups) {
    const list = Array.isArray(group && group.buckets) ? group.buckets : []
    for (const bucket of list) {
      if (!bucket || typeof bucket !== 'object') continue
      const fraction = finite(bucket.remaining_fraction ?? bucket.remainingFraction)
      if (fraction == null) continue
      const resetsAt = epochMs(bucket.reset_time ?? bucket.resetTime)
      if (resetsAt != null && resetsAt <= nowMs) continue
      const rawWindow = bucket.window ?? bucket.window_type ?? bucket.windowType ?? null
      const label = antigravityWindowLabel(rawWindow)
      const remaining = Math.max(0, Math.min(1, fraction))
      const usedPct = clampPct((1 - remaining) * 100)
      const previous = byLabel.get(label)
      if (!previous || usedPct > previous.usedPct) {
        byLabel.set(label, { label, usedPct, ...(resetsAt != null ? { resetsAt } : {}) })
      }
    }
  }
  const windows = [...byLabel.values()]
  windows.sort((a, b) => {
    const ai = AGY_LABEL_ORDER.indexOf(a.label)
    const bi = AGY_LABEL_ORDER.indexOf(b.label)
    return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi)
  })
  return windows
}

// Single-window compatibility helper: the binding (highest used) window.
export function antigravityWindowFromUsage(payload, nowMs) {
  const windows = antigravityWindowsFromUsage(payload, nowMs)
  if (!windows.length) return null
  return windows.slice().sort((a, b) => b.usedPct - a.usedPct)[0]
}

// ── Hermes ──────────────────────────────────────────────────────────────────

export function hermesBalanceFromOutput(stdout) {
  const text = cleanExecText(stdout)
  const marker = text.lastIndexOf('__TP_USAGE__')
  if (marker < 0) throw new Error('Hermes balance output missing')
  const line = text.slice(marker + '__TP_USAGE__'.length).split(/\r?\n/)[0]
  let parsed
  try { parsed = JSON.parse(line) } catch { throw new Error('Hermes balance output malformed') }
  if (!parsed || parsed.ok !== true) throw new Error('Hermes balance unavailable')
  if (parsed.logged_in !== true) return { state: PROVIDER_USAGE_STATES.SIGNED_OUT }
  const balances = parsed.balances && typeof parsed.balances === 'object' ? parsed.balances : {}
  for (const label of HERMES_BALANCE_LABELS) {
    const amount = finite(balances[label])
    if (amount != null) return { state: PROVIDER_USAGE_STATES.OK, balance: { amountLeft: amount, currency: 'USD', label } }
  }
  return { state: PROVIDER_USAGE_STATES.NO_READING }
}

const NOUS_PROVIDER = /Model:\s*\{[^\r\n]*['"]provider['"]\s*:\s*['"]nous['"][^\r\n]*\}/i
const HERMES_SECRET_ENV = /(?:TOKEN|SECRET|PASSWORD|PRIVATE_KEY|API_KEY|ACCESS_KEY|CREDENTIAL)/i
const hermesCleanEnv = (env = {}) => Object.fromEntries(Object.entries(env).filter(([key]) => !HERMES_SECRET_ENV.test(key)))

let hermesRuntimeCache = null

export function resetHermesRuntimeCache() { hermesRuntimeCache = null }

// Hermes 1.x manages its own Python and (only as `hermes`, not through a profile
// wrapper) reports how to start it: an argv whose
// last item sets up the environment and then runs the CLI. Keep the setup and run
// the balance script instead of the CLI.
export function hermesGatewayPython(output) {
  const argv = JSON.parse(String(output).trim().split(/\r?\n/).at(-1))
  const code = Array.isArray(argv) ? String(argv.at(-1)) : ''
  const cli = code.lastIndexOf('runpy.run_module(')
  if (cli < 0 || argv.at(-2) !== '-c' || !path.isAbsolute(String(argv[0]))) throw new Error('Hermes runtime command not recognised')
  return { python: argv[0], args: [...argv.slice(1, -1), `${code.slice(0, cli).trim()}\n${HERMES_BALANCE_SCRIPT}`] }
}

async function defaultReadHermes({ exec, env = process.env, timeoutMs = PROVIDER_USAGE_TIMEOUT_MS } = {}) {
  const childEnv = hermesCleanEnv(env)
  const cacheKey = `thinkpool\0${childEnv.HOME || ''}\0${childEnv.PATH || ''}\0${childEnv.XDG_DATA_HOME || ''}`
  let runtime = hermesRuntimeCache && hermesRuntimeCache.key === cacheKey ? hermesRuntimeCache : null
  if (!runtime) {
    try {
      const [versionOut, configOut] = await Promise.all([
        exec('thinkpool', ['--version'], { encoding: 'utf8', timeout: timeoutMs, env: childEnv }).then(cleanExecText),
        exec('thinkpool', ['config', 'show'], { encoding: 'utf8', timeout: timeoutMs, env: childEnv }).then(cleanExecText),
      ])
      const installRaw = versionOut.match(/Install directory:\s*(.+?)(?:\r?\n|$)/i)?.[1]
      const install = installRaw ? installRaw.trim() : ''
      if (!install || !path.isAbsolute(install)) throw new Error('Hermes install directory unavailable')
      if (!NOUS_PROVIDER.test(configOut)) throw new Error('Hermes profile is not pinned to Nous Portal')
      const config = configOut.match(/Config:\s*(.+?)(?:\r?\n|$)/i)?.[1]?.trim() || ''
      const profile = config ? path.dirname(config) : ''
      if (!profile || !path.isAbsolute(profile) || path.basename(profile) !== 'thinkpool') throw new Error('Hermes profile unavailable')
      runtime = { key: cacheKey, profile, ...(hermesUsesGateway(versionOut.match(HERMES_VERSION)?.[1])
        ? hermesGatewayPython(await exec('hermes', ['--print-runtime-command'], { encoding: 'utf8', timeout: timeoutMs, env: childEnv }).then(cleanExecText))
        : { python: path.join(install, 'venv', 'bin', 'python'), args: ['-c', HERMES_BALANCE_SCRIPT] }) }
      hermesRuntimeCache = runtime
    } catch (error) {
      hermesRuntimeCache = null
      throw error
    }
  }
  try {
    const out = await exec(runtime.python, runtime.args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      env: { ...childEnv, HERMES_HOME: runtime.profile },
    })
    return hermesBalanceFromOutput(out)
  } catch (error) {
    hermesRuntimeCache = null
    throw error
  }
}

// ── BYOK ────────────────────────────────────────────────────────────────────

const OPENROUTER_HOST = 'openrouter.ai'
const OPENROUTER_CREDITS_URL = 'https://openrouter.ai/api/v1/credits'
const OPENROUTER_KEY_URL = 'https://openrouter.ai/api/v1/key'

// The bridge's own projection labels a key (listProviders/announceProviders);
// newer bridges store `provider` on each row, older saved keys do not. Apply
// the announced id->provider label onto the raw rows, falling back to the
// row's own provider, so the usage card and the BYOK screen agree.
export function providersWithAnnouncedLabels(rows = [], announced = []) {
  const projected = new Map()
  for (const item of Array.isArray(announced) ? announced : []) {
    if (!item || typeof item.id !== 'string') continue
    const label = typeof item.provider === 'string' ? item.provider.trim() : ''
    if (label) projected.set(item.id, label)
  }
  return (Array.isArray(rows) ? rows : []).map((row) => {
    if (!row || typeof row !== 'object') return row
    const fromProjection = projected.get(row.id)
    return { ...row, provider: fromProjection || row.provider }
  })
}

export function byokProviderGroups(providers) {
  const groups = new Map()
  for (const provider of Array.isArray(providers) ? providers : []) {
    if (!provider || !provider.id || provider.id === BUILTIN_ID) continue
    const group = providerGroup(provider)
    if (!groups.has(group)) groups.set(group, { group, rows: [] })
    groups.get(group).rows.push(provider)
  }
  const list = [...groups.values()].map((group) => {
    const first = group.rows[0]
    let hostname = ''
    try { hostname = new URL(String(first.baseUrl || '')).hostname.toLowerCase() } catch { hostname = '' }
    const openrouter = hostname === OPENROUTER_HOST
    const providerField = group.rows
      .map((row) => (typeof row?.provider === 'string' ? row.provider.trim() : ''))
      .find(Boolean)
    const savedName = String(first.name || '').trim()
    // Name order: the row's provider field, then OpenRouter for the exact host,
    // then the full saved name (never a truncated first token).
    const label = (providerField || (openrouter ? 'OpenRouter' : savedName) || 'Provider').slice(0, 80)
    const keyHint = String(first.key || '').slice(-4)
    const local = !String(first.key || '').trim() && isLoopbackHost(hostname)
    return {
      group: group.group,
      rows: group.rows,
      label,
      keyHint,
      openrouter,
      local,
      key: String(first.key || ''),
    }
  })
  const counts = new Map()
  for (const item of list) counts.set(item.label, (counts.get(item.label) || 0) + 1)
  for (const item of list) {
    if ((counts.get(item.label) || 0) > 1 && item.keyHint) item.label = `${item.label} ${item.keyHint}`
  }
  return list
}

function retryAfterMsFrom(response, nowMs) {
  try {
    const raw = response?.headers?.get?.('retry-after')
    if (!raw) return null
    const seconds = Number(raw)
    if (Number.isFinite(seconds) && seconds >= 0) return Math.max(1000, Math.round(seconds * 1000))
    const date = Date.parse(raw)
    if (Number.isFinite(date)) return Math.max(1000, date - nowMs)
  } catch { /* no header */ }
  return null
}

async function openRouterGet(url, key, { fetchImpl, timeoutMs, nowMs }) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), Math.max(1, timeoutMs))
  timer.unref?.()
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      redirect: 'error',
      signal: ac.signal,
    })
    if (response?.status === 429) {
      const error = new Error('rate limited')
      const retryAfterMs = retryAfterMsFrom(response, nowMs)
      if (retryAfterMs != null) error.retryAfterMs = retryAfterMs
      throw error
    }
    if (!response || !response.ok) throw new Error('provider request failed')
    try { return await response.json() } catch { throw new Error('provider response malformed') }
  } finally {
    clearTimeout(timer)
  }
}

async function readOpenRouterGroup(item, { fetchImpl, timeoutMs, nowMs }) {
  const [creditsResult, keyResult] = await Promise.allSettled([
    openRouterGet(OPENROUTER_CREDITS_URL, item.key, { fetchImpl, timeoutMs, nowMs }),
    openRouterGet(OPENROUTER_KEY_URL, item.key, { fetchImpl, timeoutMs, nowMs }),
  ])
  let creditsLeft
  if (creditsResult.status === 'fulfilled') {
    const data = creditsResult.value && creditsResult.value.data
    const total = finite(data && data.total_credits)
    const usage = finite(data && data.total_usage)
    if (total != null && usage != null) creditsLeft = round2(total - usage)
  }
  let budget
  if (keyResult.status === 'fulfilled') {
    const data = keyResult.value && keyResult.value.data
    const limit = finite(data && data.limit)
    if (limit != null) {
      const remaining = finite(data && data.limit_remaining)
      const used = finite(data && data.usage) ?? 0
      const amountLeft = round2(remaining != null ? remaining : limit - used)
      const resetRaw = data && data.limit_reset
      const resetsAt = epochMs(resetRaw)
      const period = typeof resetRaw === 'string' && resetRaw.trim() && resetsAt == null ? resetRaw.trim().slice(0, 24) : null
      budget = {
        amountLeft,
        limit: round2(limit),
        ...(period ? { period } : {}),
        ...(resetsAt != null ? { resetsAt } : {}),
      }
    }
  }
  const rejected = [creditsResult, keyResult].filter((r) => r.status === 'rejected').map((r) => r.reason)
  const retryAfter = rejected.map((e) => Number(e && e.retryAfterMs)).find((ms) => Number.isFinite(ms) && ms > 0)
  const hasData = creditsLeft != null || budget != null
  if (!hasData) {
    if (rejected.length) {
      const error = new Error('OpenRouter unavailable')
      if (retryAfter) error.retryAfterMs = retryAfter
      throw error
    }
    return { state: PROVIDER_USAGE_STATES.NO_READING, readAt: nowMs, ...(retryAfter ? { retryAfterMs: retryAfter } : {}) }
  }
  return {
    state: PROVIDER_USAGE_STATES.OK,
    readAt: nowMs,
    ...(creditsLeft != null ? { creditsLeft } : {}),
    ...(budget ? { budget } : {}),
    ...(retryAfter ? { retryAfterMs: retryAfter } : {}),
  }
}

// ── reader factory ──────────────────────────────────────────────────────────

const baseRuntimeEntry = (meta) => ({ id: meta.id, kind: meta.kind, runtime: meta.runtime, name: meta.name, sub: meta.sub })

const sanitizeEntry = (entry) => {
  // Defensive projection: only the documented scalar/number/label fields survive.
  const out = {
    id: String(entry.id),
    kind: entry.kind === 'byok' ? 'byok' : 'runtime',
    ...(entry.runtime ? { runtime: String(entry.runtime) } : {}),
    name: String(entry.name || ''),
    sub: String(entry.sub || ''),
    state: Object.values(PROVIDER_USAGE_STATES).includes(entry.state) ? entry.state : PROVIDER_USAGE_STATES.UNAVAILABLE,
    readAt: finite(entry.readAt) ?? Date.now(),
    ...(entry.pending === true ? { pending: true } : {}),
  }
  if (Array.isArray(entry.windows)) {
    out.windows = entry.windows.map((win) => {
      const clean = { label: String(win.label || '').slice(0, 32) }
      if (finite(win.usedPct) != null) clean.usedPct = clampPct(win.usedPct)
      if (finite(win.remainingPct) != null) clean.remainingPct = clampPct(win.remainingPct)
      if (finite(win.resetsAt) != null) clean.resetsAt = Math.round(finite(win.resetsAt))
      return clean
    })
  }
  if (entry.balance && finite(entry.balance.amountLeft) != null) {
    out.balance = {
      amountLeft: finite(entry.balance.amountLeft),
      currency: String(entry.balance.currency || 'USD').slice(0, 8),
      label: String(entry.balance.label || '').slice(0, 40),
    }
  }
  if (finite(entry.creditsLeft) != null) out.creditsLeft = finite(entry.creditsLeft)
  if (entry.budget && finite(entry.budget.amountLeft) != null && finite(entry.budget.limit) != null) {
    out.budget = {
      amountLeft: finite(entry.budget.amountLeft),
      limit: finite(entry.budget.limit),
    }
    if (String(entry.budget.period || '').trim()) out.budget.period = String(entry.budget.period).trim().slice(0, 24)
    if (finite(entry.budget.resetsAt) != null) out.budget.resetsAt = Math.round(finite(entry.budget.resetsAt))
  }
  return out
}

export function pruneExpiredWindows(entry, nowMs) {
  if (!entry || !Array.isArray(entry.windows)) return entry
  const windows = entry.windows.filter((win) => win.resetsAt == null || win.resetsAt > nowMs)
  if (windows.length === entry.windows.length) return entry
  if (!windows.length) {
    const { windows: _dropped, ...rest } = entry
    return { ...rest, state: PROVIDER_USAGE_STATES.NO_READING }
  }
  return { ...entry, windows }
}

export function createProviderUsageReader({
  fetchImpl = globalThis.fetch,
  exec = execFileAsync,
  now = () => Date.now(),
  timeoutMs = PROVIDER_USAGE_TIMEOUT_MS,
  agyTimeoutMs = AGY_USAGE_TIMEOUT_MS,
  graceMs = PROVIDER_USAGE_GRACE_MS,
  cacheMs = PROVIDER_USAGE_CACHE_MS,
  providers = () => providersWithAnnouncedLabels(loadProviders(), announceProviders()),
  enabledRuntimes = () => agentVisibilityStates(installedAgentCommands()).filter((agent) => agent.enabled).map((agent) => agent.cmd),
  askClaudeSnapshots = async () => [],
  readClaudeLive = async () => null,
  claudeStore = claudeStorePath(),
  codexLimits = defaultCodexLimits,
  codexLoginStatus = defaultCodexLoginStatus,
  readHermes = defaultReadHermes,
  onTiming = null,
  env = process.env,
  cwd = process.cwd(),
} = {}) {
  const cache = new Map()
  const emitTiming = (base, state, startedAt, cached = false) => {
    if (typeof onTiming !== 'function') return
    try {
      onTiming({
        id: base.id,
        state,
        ms: cached ? 0 : Math.max(0, Math.round(performance.now() - startedAt)),
        cached,
      })
    } catch { /* observer is never control flow */ }
  }

  const readRuntime = async (cmd) => {
    if (cmd === 'claude') {
      const nowMs = now()
      const [current, asked] = await Promise.all([
        Promise.resolve().then(readClaudeLive).catch(() => null),
        Promise.resolve().then(askClaudeSnapshots).catch(() => []),
      ])
      const snapshots = [current, ...(Array.isArray(asked) ? asked : [])]
      const live = pickFreshestClaudeSnapshot(snapshots)
      const stored = loadClaudeSnapshot(claudeStore)
      let freshest = stored
      if (live && (!stored || live.at > stored.at)) {
        // Never overwrite a newer stored snapshot with an older live lane.
        if (!stored || live.at > stored.at) storeClaudeSnapshotIfNewer(live, claudeStore)
        freshest = live
      }
      if (!freshest) return { state: PROVIDER_USAGE_STATES.NO_READING, readAt: nowMs, windows: [] }
      const windows = claudeWindowsAt(freshest, nowMs)
      if (!windows.length) return { state: PROVIDER_USAGE_STATES.NO_READING, readAt: nowMs, windows: [] }
      return { state: PROVIDER_USAGE_STATES.OK, readAt: freshest.at, windows }
    }
    if (cmd === 'codex') {
      const nowMs = now()
      const signedIn = await codexLoginStatus({ env, cwd, timeoutMs, exec })
      if (signedIn === false) return { state: PROVIDER_USAGE_STATES.SIGNED_OUT, readAt: nowMs }
      const snapshot = await codexLimits({ env, cwd, timeoutMs, exec })
      if (!snapshot) return { state: PROVIDER_USAGE_STATES.NO_READING, readAt: nowMs }
      const windows = codexWindowsFromSnapshot(snapshot, nowMs)
      if (!windows.length) return { state: PROVIDER_USAGE_STATES.NO_READING, readAt: nowMs }
      return { state: PROVIDER_USAGE_STATES.OK, readAt: nowMs, windows }
    }
    if (cmd === 'agy') {
      const nowMs = now()
      try {
        await exec('agy', ['login', '--status'], { encoding: 'utf8', timeout: agyTimeoutMs, env })
      } catch (error) {
        // Only a normal non-zero exit from the status command means signed out.
        // ENOENT (agy missing), EACCES, spawn errors and timeouts are unavailable.
        if (execNormalNonZeroExit(error)) return { state: PROVIDER_USAGE_STATES.SIGNED_OUT, readAt: nowMs }
        throw error
      }
      const out = await exec('agy', ['usage', '--json'], { encoding: 'utf8', timeout: agyTimeoutMs, env })
      let payload
      try { payload = JSON.parse(cleanExecText(out)) } catch { throw new Error('agy usage output malformed') }
      const windows = antigravityWindowsFromUsage(payload, nowMs)
      if (!windows.length) return { state: PROVIDER_USAGE_STATES.NO_READING, readAt: nowMs }
      return { state: PROVIDER_USAGE_STATES.OK, readAt: nowMs, windows }
    }
    if (cmd === 'thinkpool') {
      const nowMs = now()
      const result = await readHermes({ exec, env, timeoutMs })
      if (!result || result.state !== PROVIDER_USAGE_STATES.OK) {
        return { state: (result && result.state) || PROVIDER_USAGE_STATES.UNAVAILABLE, readAt: nowMs }
      }
      return { state: PROVIDER_USAGE_STATES.OK, readAt: nowMs, balance: result.balance }
    }
    return { state: PROVIDER_USAGE_STATES.UNSUPPORTED, readAt: now() }
  }

  const getOrRead = (key, base, readerFn, limitMs = timeoutMs) => {
    let slot = cache.get(key)
    if (!slot) { slot = { good: null, fetchedAt: 0, retryAfterUntil: 0, failed: false, inflight: null }; cache.set(key, slot) }
    const at = now()
    const cachedResult = (stateOverride, emit = true) => {
      const pruned = pruneExpiredWindows(slot.good, now())
      const entry = stateOverride && pruned.state !== PROVIDER_USAGE_STATES.NO_READING
        ? { ...pruned, state: stateOverride }
        : pruned
      if (emit) emitTiming(base, entry.state, 0, true)
      return entry
    }
    if (slot.retryAfterUntil > at) {
      if (slot.good && !slot.failed) return Promise.resolve(cachedResult(null))
      if (slot.good) return Promise.resolve(cachedResult(PROVIDER_USAGE_STATES.UNAVAILABLE))
      return Promise.resolve({ ...base, state: PROVIDER_USAGE_STATES.UNAVAILABLE, readAt: at })
    }
    if (slot.fetchedAt && at - slot.fetchedAt < cacheMs) {
      if (!slot.failed && slot.good) return Promise.resolve(cachedResult(null))
      if (slot.good) return Promise.resolve(cachedResult(PROVIDER_USAGE_STATES.UNAVAILABLE))
      return Promise.resolve({ ...base, state: PROVIDER_USAGE_STATES.UNAVAILABLE, readAt: slot.fetchedAt })
    }
    if (slot.inflight) return slot.inflight
    const startedAt = performance.now()
    const promise = (async () => {
      try {
        const result = await withTimeout(Promise.resolve().then(readerFn), limitMs, 'provider usage timed out')
        const { retryAfterMs, ...data } = result || {}
        const entry = sanitizeEntry({ ...base, ...data, readAt: data.readAt ?? now() })
        slot.good = entry
        slot.failed = false
        slot.fetchedAt = now()
        if (Number.isFinite(Number(retryAfterMs)) && Number(retryAfterMs) > 0) {
          slot.retryAfterUntil = now() + Number(retryAfterMs)
        }
        emitTiming(base, entry.state, startedAt, false)
        return entry
      } catch (error) {
        const failedAt = now()
        slot.failed = true
        slot.fetchedAt = failedAt
        const retry = Number(error && error.retryAfterMs)
        if (Number.isFinite(retry) && retry > 0) slot.retryAfterUntil = failedAt + retry
        if (slot.good) {
          const entry = cachedResult(PROVIDER_USAGE_STATES.UNAVAILABLE, false)
          emitTiming(base, entry.state, startedAt, false)
          return entry
        }
        emitTiming(base, PROVIDER_USAGE_STATES.UNAVAILABLE, startedAt, false)
        return sanitizeEntry({ ...base, state: PROVIDER_USAGE_STATES.UNAVAILABLE, readAt: failedAt })
      } finally {
        if (slot.inflight === promise) slot.inflight = null
      }
    })()
    slot.inflight = promise
    return promise
  }

  // A slow provider answers with what is known (last good numbers, or none) and
  // `pending`, while its read keeps running for the next request to pick up.
  const withinGrace = (key, base, task) => {
    let timer = null
    const early = new Promise((resolve) => {
      timer = setTimeout(() => {
        const good = pruneExpiredWindows(cache.get(key)?.good, now())
        resolve({ ...(good || { ...base, state: PROVIDER_USAGE_STATES.UNAVAILABLE, readAt: now() }), pending: true })
      }, graceMs)
    })
    return Promise.race([task, early]).finally(() => clearTimeout(timer))
  }

  const read = async () => {
    const commands = new Set(
      (Array.isArray(enabledRuntimes) ? enabledRuntimes : (typeof enabledRuntimes === 'function' ? enabledRuntimes() : []))
        .map((cmd) => String(cmd || '').toLowerCase()),
    )
    const tasks = []
    for (const cmd of RUNTIME_ORDER) {
      if (!commands.has(cmd)) continue
      const meta = RUNTIME_META[cmd]
      const base = baseRuntimeEntry(meta)
      if (cmd === 'agy') tasks.push(withinGrace(meta.id, base, getOrRead(meta.id, base, () => readRuntime(cmd), agyTimeoutMs)))
      else tasks.push(getOrRead(meta.id, base, () => readRuntime(cmd)))
    }
    let groups = []
    try {
      const list = typeof providers === 'function' ? providers() : providers
      groups = byokProviderGroups(list)
    } catch { groups = [] }
    for (const item of groups) {
      const base = {
        id: `byok:${item.group}`,
        kind: ENTRY_KIND.BYOK,
        name: item.label,
        sub: item.local ? 'Local model' : 'Connected API Key',
      }
      tasks.push(getOrRead(base.id, base, async () => {
        if (!item.openrouter) return { state: PROVIDER_USAGE_STATES.UNSUPPORTED, readAt: now() }
        if (!item.key) return { state: PROVIDER_USAGE_STATES.UNSUPPORTED, readAt: now() }
        return readOpenRouterGroup(item, { fetchImpl, timeoutMs, nowMs: now() })
      }))
    }
    return Promise.all(tasks).then((entries) => entries.map(sanitizeEntry))
  }

  const reset = () => cache.clear()
  return { read, reset }
}

// The owner-only RPC answer. A bridge whose BRIDGE_ID does not match answers
// nothing at all; the matching bridge returns the sanitized provider list.
export async function answerUsageRequest({ ownBridgeId, payload, readUsage }) {
  const target = String(payload?.bridgeId || '')
  if (!ownBridgeId || target !== String(ownBridgeId)) return null
  const nonce = payload?.nonce
  try {
    const providers = await readUsage()
    return { nonce, ok: true, bridgeId: ownBridgeId, providers }
  } catch {
    return { nonce, ok: false, bridgeId: ownBridgeId, providers: [] }
  }
}
