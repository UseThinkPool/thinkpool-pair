// Room kind (supabase/migrations/20261214060000_code_session_kind.sql): a room is
// 'coding' or 'assistant' from creation and never changes. The bridge reads it
// once it can, and from then on it is authoritative for whether ordinary Claude
// lanes run as personal assistants. Until it is known (older database, no token
// yet, network blip) the owner's profile list `personalRooms` is the fallback,
// so nothing changes for a room before its kind can be read.

const KINDS = new Set(['coding', 'assistant'])

/** GET code_sessions.kind for one room. Resolves 'coding' | 'assistant' | null. */
export async function fetchRoomKind({ supabaseUrl, anonKey, token, room, fetchImpl = fetch, timeoutMs = 5000 }) {
  if (!supabaseUrl || !room) return null
  const headers = { apikey: anonKey }
  if (token) headers.Authorization = `Bearer ${token}`
  const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined
  const r = await fetchImpl(`${supabaseUrl}/rest/v1/code_sessions?select=kind&code=eq.${encodeURIComponent(room)}`, { headers, signal })
  if (!r.ok) return null
  const rows = await r.json().catch(() => null)
  const kind = Array.isArray(rows) ? rows[0]?.kind : null
  return KINDS.has(kind) ? kind : null
}

/**
 * Immutable-once-known cache. `peek()` never waits (and starts a load when the
 * kind is unknown and the retry window has passed); `get()` waits for one load.
 * A failed or empty load leaves it unknown and retries after `retryMs`.
 */
export function createRoomKindCache({ load, retryMs = 60_000, now = () => Date.now() } = {}) {
  let kind = null
  let lastAttempt = -Infinity
  let pending = null
  const refresh = () => {
    if (kind || pending || now() - lastAttempt < retryMs) return pending
    lastAttempt = now()
    pending = Promise.resolve()
      .then(() => load())
      .then((value) => { if (KINDS.has(value)) kind = value })
      .catch(() => { /* stay unknown; retried after retryMs */ })
      .finally(() => { pending = null })
    return pending
  }
  return {
    peek() { if (!kind) refresh(); return kind },
    async get() { if (!kind) await refresh(); return kind },
    set(value) { if (KINDS.has(value)) kind = value },
  }
}

/** Assistant mode: the room's kind when known, else the legacy profile list. */
export function isAssistantRoom(kind, profilePersonal) {
  if (kind === 'assistant') return true
  if (kind === 'coding') return false
  return profilePersonal === true
}
