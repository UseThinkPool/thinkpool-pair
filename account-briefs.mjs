const clip = (value, max = 12000) => String(value || '').slice(0, max)

export const BRIEF_OWNER_ONLY_REASON = 'Briefs are private to their owner. This turn was not verified as owner-authored. Ask the Brief owner to make the request, or use Brief content they explicitly shared in the room.'
export const BRIEF_AUTHOR_UNVERIFIED_REASON = 'Briefs stayed private because thinkpool could not verify who authored this turn. Ask the Brief owner to retry the request.'

const denied = (code, reason = BRIEF_OWNER_ONLY_REASON) => ({ ok: false, code, reason })
const defaultWait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function createBriefTurnAccess({ cid, claimedAuthorId, terminalId, turnRev } = {}) {
  return {
    cid: String(cid || ''),
    claimedAuthorId: String(claimedAuthorId || ''),
    terminalId: String(terminalId || ''),
    turnRev: Number(turnRev) || 0,
  }
}

/**
 * Authorize one private Brief tool call against the durable human turn.
 *
 * `claimedAuthorId` is only an early rejection hint. The browser can forge a
 * broadcast field, so positive authorization always comes from code_messages,
 * whose INSERT policy binds author_id to auth.uid(). The turn revision prevents
 * an owner grant from leaking into the next human, injected, or resumed turn.
 */
export async function verifyBriefTurnAccess({
  access,
  currentTurnRev,
  ownerUserId,
  roomCode,
  supabaseUrl,
  anonKey,
  token,
  fetchImpl = fetch,
  waitImpl = defaultWait,
  retryDelays = [0, 80, 240, 600],
} = {}) {
  if (!access?.cid || !access?.terminalId || !access?.turnRev) return denied('missing_turn')
  if (Number(access.turnRev) !== Number(currentTurnRev)) return denied('stale_turn')
  if (!ownerUserId || !access.claimedAuthorId || access.claimedAuthorId !== ownerUserId) return denied('not_owner')
  if (!roomCode || !supabaseUrl || !anonKey || !token) return denied('unverified_author', BRIEF_AUTHOR_UNVERIFIED_REASON)

  const url = new URL('/rest/v1/code_messages', String(supabaseUrl))
  url.searchParams.set('select', 'author_id,payload')
  url.searchParams.set('session_code', `eq.${roomCode}`)
  url.searchParams.set('id', `eq.${access.cid}`)
  url.searchParams.set('limit', '1')

  for (const delay of retryDelays) {
    if (Number(delay) > 0) await waitImpl(Number(delay))
    let response
    try {
      response = await fetchImpl(url.toString(), {
        headers: { apikey: anonKey, Authorization: `Bearer ${token}` },
      })
    } catch {
      continue
    }
    if (!response?.ok) return denied('unverified_author', BRIEF_AUTHOR_UNVERIFIED_REASON)
    const rows = await response.json().catch(() => [])
    const row = Array.isArray(rows) ? rows[0] : null
    if (!row) continue
    if (row.author_id !== ownerUserId) return denied('author_mismatch')
    const payload = row.payload
    if (payload?.__struct !== true
      || payload?.kind !== 'you'
      || String(payload?.cid || '') !== access.cid
      || String(payload?.term || '') !== access.terminalId) {
      return denied('invalid_turn_record', BRIEF_AUTHOR_UNVERIFIED_REASON)
    }
    return { ok: true, code: 'owner_authored', text: String(payload.text || '') }
  }
  return denied('unverified_author', BRIEF_AUTHOR_UNVERIFIED_REASON)
}

function filterBriefs(briefs, { view = 'all', pinned, since, query, limit = 20 } = {}) {
  const sinceMs = since == null ? 0 : Number.isFinite(Number(since)) ? Number(since) : Date.parse(String(since)) || 0
  const needle = String(query || '').trim().toLowerCase()
  return (Array.isArray(briefs) ? briefs : [])
    .filter((brief) => {
      if (view === 'inbox' && brief.archivedAt) return false
      if (view === 'pinned' && (!brief.pinnedAt || brief.archivedAt)) return false
      if (view === 'archived' && !brief.archivedAt) return false
      if (pinned != null && !!brief.pinnedAt !== pinned) return false
      if (sinceMs && Date.parse(brief.updatedAt || brief.capturedAt || 0) < sinceMs) return false
      if (needle && ![brief.title, brief.cleanNote, brief.transcript]
        .some((value) => String(value || '').toLowerCase().includes(needle))) return false
      return true
    })
    .slice(0, Math.max(1, Math.min(100, Number(limit) || 20)))
}

export async function fetchAccountBriefs({ webBase, token, fetchImpl = fetch } = {}) {
  if (!token) throw new Error('The account bridge is not authenticated, so Briefs cannot be read.')
  const response = await fetchImpl(`${String(webBase || '').replace(/\/$/, '')}/api/briefs`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(body.error || `Briefs request failed (${response.status})`)
  return Array.isArray(body.briefs) ? body.briefs : []
}

export async function listAccountBriefs(options, args = {}) {
  const briefs = filterBriefs(await fetchAccountBriefs(options), args)
  return briefs.map((brief) => ({
    id: brief.id,
    title: clip(brief.title, 240),
    cleanNote: clip(brief.cleanNote, 1500),
    actions: brief.actions || [],
    openQuestions: brief.openQuestions || [],
    status: brief.status,
    source: brief.source,
    pinnedAt: brief.pinnedAt,
    archivedAt: brief.archivedAt,
    updatedAt: brief.updatedAt,
  }))
}

export async function searchAccountBriefs(options, args = {}) {
  return listAccountBriefs(options, { ...args, query: args.query, limit: args.limit || 12 })
}

export async function readAccountBrief(options, { id } = {}) {
  const briefs = await fetchAccountBriefs(options)
  const brief = briefs.find((candidate) => candidate.id === id)
  if (!brief) return null
  return {
    id: brief.id,
    title: clip(brief.title, 240),
    cleanNote: clip(brief.cleanNote),
    actions: brief.actions || [],
    openQuestions: brief.openQuestions || [],
    transcript: clip(brief.transcript),
    cleanup: brief.cleanup || {},
    status: brief.status,
    source: brief.source,
    revision: brief.revision,
    pinnedAt: brief.pinnedAt,
    archivedAt: brief.archivedAt,
    capturedAt: brief.capturedAt,
    updatedAt: brief.updatedAt,
  }
}
