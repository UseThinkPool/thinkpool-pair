const EVENTS = new Set(['bootstrap', 'build', 'joined', 'error', 'rejoin', 'visibility', 'online', 'offline', 'phase'])
const REASONS = new Set(['visibility', 'pageshow', 'online', 'foreground-retry', 'terminal-retry'])
const STATES = new Set(['SUBSCRIBED', 'CHANNEL_ERROR', 'TIMED_OUT', 'CLOSED', 'idle', 'offline', 'reconnecting', 'syncing', 'caught-up', 'connected', 'connecting', 'disconnected', 'disconnecting', 'open', 'closed', 'visible', 'hidden'])
const FAILURES = new Set(['auth-expired', 'authorization', 'timeout', 'transport', 'unknown'])
const PHASES = new Set(['room-mounted', 'metadata-ready', 'transcript-seed-ready', 'roster-ready', 'replay-ready', 'room-presence-ready', 'bridge-present', 'account-presence-ready', 'initial-view-painted'])
const boundedMs = value => Number.isFinite(value) ? Math.min(86_400_000, Math.max(0, Math.round(value))) : undefined

export function connectionFailure(error) {
  const message = String(error?.message || error || '')
  if (/jwt|token.*expir|expir.*token/i.test(message)) return 'auth-expired'
  if (/unauthori[sz]ed|permission|forbidden/i.test(message)) return 'authorization'
  if (/timeout|timed.out/i.test(message)) return 'timeout'
  if (/socket|network|connection/i.test(message)) return 'transport'
  return 'unknown'
}

function safeEntry(input) {
  if (!input || !EVENTS.has(input.event)) return null
  const out = { event: input.event }
  for (const key of ['ms', 'attempt', 'ageMs']) {
    const value = boundedMs(input[key])
    if (value !== undefined) out[key] = value
  }
  if (REASONS.has(input.reason)) out.reason = input.reason
  if (STATES.has(input.state)) out.state = input.state
  if (STATES.has(input.socket)) out.socket = input.socket
  if (FAILURES.has(input.failure)) out.failure = input.failure
  if (PHASES.has(input.phase)) out.phase = input.phase
  if (typeof input.online === 'boolean') out.online = input.online
  if (typeof input.hidden === 'boolean') out.hidden = input.hidden
  return out
}

// A small tab-local flight recorder survives refresh/offline without collecting
// message text, account ids, URLs, tokens or raw provider errors. It is sent only
// to the authenticated room once that room's main channel joins again.
export function createConnectionDiagnostics({ storage, key, now = Date.now, randomId = () => globalThis.crypto?.randomUUID?.() || `c${Math.random().toString(36).slice(2)}`, platform = 'other' } = {}) {
  let clientId = randomId()
  let entries = []
  try {
    const saved = JSON.parse(storage?.getItem(key) || 'null')
    if (/^[\w-]{1,64}$/.test(saved?.clientId)) clientId = saved.clientId
    entries = (Array.isArray(saved?.entries) ? saved.entries : []).slice(-32).flatMap(row => {
      const safe = safeEntry(row)
      return safe && Number.isFinite(row.at) && now() - row.at < 86_400_000 ? [{ ...safe, at: row.at }] : []
    }).slice(-32)
  } catch { /* unavailable/private storage uses the same bounded in-memory buffer */ }
  const persist = () => { try { storage?.setItem(key, JSON.stringify({ clientId, entries })) } catch { /* diagnostics never block a room */ } }
  return {
    record(event, fields = {}) {
      const entry = safeEntry({ ...fields, event })
      if (!entry) return
      entries.push({ ...entry, at: now() })
      entries = entries.slice(-32)
      persist()
    },
    snapshot() {
      return { version: 1, clientId, platform: ['ios', 'android'].includes(platform) ? platform : 'other',
        entries: entries.map(({ at, ...row }) => ({ ...row, ageMs: boundedMs(now() - at) })) }
    },
  }
}

// Every field is allowlisted again at the receiving boundary. Room members may
// send frames, but cannot use diagnostics as an unbounded host-log write API.
export function createRecoveryDiagnosticsReceiver({ now = Date.now, emit } = {}) {
  let windowAt = 0, count = 0
  const clients = new Map()
  return payload => {
    if (payload?.version !== 1 || !/^[\w-]{1,64}$/.test(payload?.clientId) || !Array.isArray(payload.entries)) return false
    if (payload.entries.length < 1 || payload.entries.length > 32) return false
    const entries = payload.entries.map(safeEntry)
    if (entries.some(entry => !entry)) return false
    const time = now()
    if (time - windowAt >= 60_000) { windowAt = time; count = 0; clients.clear() }
    if (count >= 12 || (clients.has(payload.clientId) && time - clients.get(payload.clientId) < 10_000)) return false
    clients.set(payload.clientId, time); count++
    emit({ version: 1, clientId: payload.clientId, platform: ['ios', 'android'].includes(payload.platform) ? payload.platform : 'other', entries })
    return true
  }
}
