// Personal profile: one owner-private Markdown document per account that agents
// read for context and edit item by item. The API (api/profile.js) owns storage;
// this module holds the pure Markdown edit rules shared by the API and bridge,
// plus the bridge's thin account client.

export const PROFILE_MAX_CHARS = 16_000
export const PROFILE_ITEM_MAX_CHARS = 600
export const PROFILE_SECTION_MAX_CHARS = 80
export const PROFILE_REASON_MAX_CHARS = 200
export const PROFILE_EDIT_OPS = Object.freeze(['add', 'replace', 'remove'])

export const PROFILE_TEMPLATE = [
  '# About me',
  '',
  '## Basics',
  '',
  '## Health',
  '',
  '## Goals',
  '',
  '## Preferences',
  '',
].join('\n')

// The one durability rule every profile surface (personal prompt, room hint,
// read_profile/update_profile/propose_profile descriptions, room capabilities)
// carries. Slow-changing facts only; an explicit owner request still wins.
export const PROFILE_SECTION_EXAMPLES = 'Basics, Health, Goals, Preferences'
export const PROFILE_DURABILITY_RULE = 'Only slow-changing facts about the owner that should still be true in about six months belong in the profile: body and health facts, dated medications, constraints, recurring preferences, and long-term goals. Never save or propose plans, purchases, gifts, trips, prices, current games, shows, or books, anything tied to one date or holiday, or your own suggestions. Write one fact per item, dated in parentheses when it can change. An explicit owner request still wins over this list, but never for secrets or other people\'s private details.'

export const PROFILE_OWNER_ONLY_REASON = 'The personal profile is private to the bridge account owner. This turn was not verified as owner-authored, so the profile stayed closed.'

// The profile belongs to Assistant rooms (Maks, 2026-12-24). In a coding room it
// stays closed unless the owner's own message names it: a plain "remember this"
// there is about the project, not about the person.
const PROFILE_NAMED_RE = /\b(?:my|personal|thinkpool)\s+(?:personal\s+|thinkpool\s+)?(?:profile|memory|memories)\b/i
export const PROFILE_CODING_ROOM_REASON = 'This is a coding room, so the personal profile stayed closed: nothing was read or saved. It opens here only when the owner names it in their message, for example "save this to my profile". Treat "remember this" as a note about the project, and do not retry this call for the current message.'
export const profileOpenInRoom = ({ assistantRoom = false, text = '' } = {}) => assistantRoom === true || PROFILE_NAMED_RE.test(String(text || ''))

// Assistant personality: how agents sound in Assistant rooms. The owner edits it
// in Settings; NULL in personal_profiles.personality means "use the default", so
// accounts that never touched it follow later changes to this text. The length
// mirrors the CHECK in 20261231190000_assistant_personality.sql.
export const PERSONALITY_MAX_CHARS = 2_000
export const DEFAULT_PERSONALITY = 'Be calm, warm and direct. Lead with the answer, then the reasoning that matters. Use plain words and keep it as short as the question allows. No flattery, no filler, no restating the question, no padded closing offers.'
export const PERSONALITY_SCOPE_RULE = 'It sets voice, tone, and style only. It never changes facts, accuracy, safety, privacy, permissions, or any other instruction you have. Keep it up in every reply, not only the first. Files and documents you write stay in a neutral tone unless the owner asks otherwise. If the owner is in distress or an emergency, drop any character and answer plainly.'

/** Stored form of an edited personality: null when it is blank or the default. */
export function normalizePersonality(value) {
  const text = String(value ?? '').replace(/\r\n?/g, '\n').replaceAll('\0', '').trim()
  if (text.length > PERSONALITY_MAX_CHARS) return fail('personality_too_long', `The personality is limited to ${PERSONALITY_MAX_CHARS} characters.`)
  return { ok: true, personality: !text || text === DEFAULT_PERSONALITY ? null : text }
}

/** The text agents follow for a stored value (null, blank, or invalid means default). */
export function personalityText(stored) {
  const result = normalizePersonality(stored)
  return (result.ok && result.personality) || DEFAULT_PERSONALITY
}

/** The personality as an instruction block; `changed` replaces an earlier one. */
export function personalityBlock(stored, { changed = false } = {}) {
  const head = changed
    ? 'PERSONALITY UPDATED: the owner changed how you sound. This replaces any earlier personality in this conversation.'
    : 'PERSONALITY: the owner chose how you sound in Assistant rooms.'
  return `${head} ${PERSONALITY_SCOPE_RULE}\n<<<PERSONALITY\n${personalityText(stored)}\nPERSONALITY>>>`
}

const oneLine = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
const sectionKey = (value) => oneLine(value, PROFILE_SECTION_MAX_CHARS).replace(/^#+\s*/, '').toLowerCase()
const itemText = (line) => line.replace(/^\s*[-*]\s+/, '').trim()
const isItem = (line) => /^\s*[-*]\s+\S/.test(line)

/** Split a profile into a preamble and `## ` sections, keeping every line. */
export function parseProfile(body) {
  const lines = String(body ?? '').replace(/\r\n?/g, '\n').split('\n')
  const preamble = []
  const sections = []
  let current = null
  for (const line of lines) {
    const heading = line.match(/^##\s+(.+?)\s*$/)
    if (heading) {
      current = { title: heading[1], lines: [] }
      sections.push(current)
    } else if (current) current.lines.push(line)
    else preamble.push(line)
  }
  return { preamble, sections }
}

export function serializeProfile({ preamble, sections }) {
  const parts = [preamble.join('\n').replace(/\n+$/, '')]
  for (const section of sections) {
    const body = section.lines.join('\n').replace(/^\n+|\n+$/g, '')
    parts.push(`## ${section.title}${body ? `\n\n${body}` : ''}`)
  }
  return `${parts.filter((part, index) => index > 0 || part).join('\n\n')}\n`
}

const fail = (code, message) => ({ ok: false, code, message })

/**
 * Apply one item-level edit. Agents never rewrite the whole document, so two
 * terminals saving different facts cannot erase each other.
 */
export function applyProfileEdit(body, edit = {}) {
  const op = String(edit.op || '')
  if (!PROFILE_EDIT_OPS.includes(op)) return fail('invalid_op', 'op must be add, replace, or remove')
  const wanted = sectionKey(edit.section)
  if (!wanted) return fail('invalid_section', 'section is required, for example Basics or Preferences')
  const text = oneLine(edit.text, PROFILE_ITEM_MAX_CHARS)
  const match = oneLine(edit.match, PROFILE_ITEM_MAX_CHARS).toLowerCase()
  if ((op === 'add' || op === 'replace') && !text) return fail('invalid_text', 'text is required for add and replace')
  if ((op === 'replace' || op === 'remove') && !match) return fail('invalid_match', 'match is required for replace and remove: a unique part of the existing item')

  const doc = parseProfile(body || PROFILE_TEMPLATE)
  let section = doc.sections.find((candidate) => sectionKey(candidate.title) === wanted)
  if (!section) {
    if (op !== 'add') return fail('section_not_found', `No section named "${oneLine(edit.section, PROFILE_SECTION_MAX_CHARS)}"`)
    section = { title: oneLine(edit.section, PROFILE_SECTION_MAX_CHARS).replace(/^#+\s*/, ''), lines: [] }
    doc.sections.push(section)
  }

  let summary
  let saved = text
  if (op === 'add') {
    if (section.lines.some((line) => isItem(line) && itemText(line).toLowerCase() === text.toLowerCase())) {
      return { ok: true, unchanged: true, body: serializeProfile(doc), summary: `${section.title}: already saved` }
    }
    let at = section.lines.length
    while (at > 0 && !section.lines[at - 1].trim()) at -= 1
    section.lines.splice(at, 0, `- ${text}`)
    summary = `${section.title}: ${text}`
  } else {
    const hits = section.lines
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => isItem(line) && itemText(line).toLowerCase().includes(match))
    if (!hits.length) return fail('item_not_found', `No item in ${section.title} contains "${oneLine(edit.match, 80)}"`)
    if (hits.length > 1) return fail('item_ambiguous', `${hits.length} items in ${section.title} contain "${oneLine(edit.match, 80)}"; use a more specific match`)
    const [{ line, index }] = hits
    if (op === 'replace') {
      section.lines[index] = `- ${text}`
      summary = `${section.title}: ${text}`
    } else {
      section.lines.splice(index, 1)
      saved = itemText(line)
      summary = `${section.title}: removed "${saved.slice(0, 80)}"`
    }
  }

  const next = serializeProfile(doc)
  if (next.length > PROFILE_MAX_CHARS) return fail('profile_full', `The profile would exceed ${PROFILE_MAX_CHARS} characters. Remove or merge stale items first.`)
  return { ok: true, unchanged: next === serializeProfile(parseProfile(body || PROFILE_TEMPLATE)), body: next, summary, change: { op, section: section.title, text: saved } }
}

export function normalizeProfileBody(body) {
  const text = String(body ?? '').replace(/\r\n?/g, '\n')
  if (text.length > PROFILE_MAX_CHARS) return fail('profile_full', `The profile is limited to ${PROFILE_MAX_CHARS} characters.`)
  return { ok: true, body: text.trim() ? `${text.replace(/\s+$/, '')}\n` : '' }
}

// One short, runtime-neutral note added to the first turn of a lane in a
// personal room (and again after another lane changes the profile). The data
// itself is released only through the owner-verified read_profile tool.
export function personalRoomHint({ revision, changed = false } = {}) {
  const head = changed
    ? `PERSONAL PROFILE UPDATED (revision ${revision}): another terminal changed the owner's profile. Call read_profile before relying on earlier profile details.`
    : 'PERSONAL ROOM: the room owner keeps a private profile of slow-changing facts, preferences, and goals. Call read_profile once before answering in this terminal and use it as background context.'
  return `${head} Profile saves have two paths. When the owner explicitly asks you to remember, change, or forget something, use update_profile directly: one item per call, in the fitting section (${PROFILE_SECTION_EXAMPLES}), dated in parentheses when it can change (for example "Weight: 89 kg (2026-12-11)"), replacing an outdated item instead of adding a duplicate. When you notice a durable fact yourself, use propose_profile with a reason: it only raises a Remember this? card and writes nothing unless the owner taps Remember. ${PROFILE_DURABILITY_RULE} After a direct save, mention it in one short clause.`
}

// ── bridge account client ───────────────────────────────────────────────────

async function profileRequest({ webBase, token, fetchImpl = fetch }, { method = 'GET', body, query = '' } = {}) {
  if (!webBase || !token) throw new Error('Profile service is not configured on this bridge')
  const response = await fetchImpl(`${String(webBase).replace(/\/$/, '')}/api/profile${query}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) {
    const error = new Error(payload?.error || `Profile request failed (${response.status})`)
    error.status = response.status
    error.code = payload?.code
    throw error
  }
  return payload
}

export const fetchAccountProfile = (options) => profileRequest(options)
export const editAccountProfile = (options, edit) => profileRequest(options, { method: 'POST', body: { action: 'edit', source: 'agent', ...edit } })
export const restoreAccountProfile = (options, { revision, reason } = {}) => profileRequest(options, { method: 'POST', body: { action: 'restore', revision, reason, source: 'agent' } })
export const setPersonalRoom = (options, { room, personal }) => profileRequest(options, { method: 'POST', body: { action: 'room', room, personal: !!personal } })

/**
 * Small TTL cache for the one question the bridge asks every turn: is this room
 * personal, and at which profile revision? Failures read as "not personal".
 */
export function createPersonalRoomCache({ load, ttlMs = 60_000, now = () => Date.now() } = {}) {
  let value = null
  let at = 0
  let inflight = null
  const read = (profile) => ({
    rooms: Array.isArray(profile.personalRooms) ? profile.personalRooms.map(String) : [],
    revision: Number(profile.revision) || 0,
    personality: typeof profile.personality === 'string' ? profile.personality : null,
  })
  const refresh = () => {
    if (!inflight) {
      inflight = Promise.resolve()
        .then(load)
        .then((payload) => {
          value = read(payload?.profile || {})
          at = now()
          return value
        })
        .catch(() => value)
        .finally(() => { inflight = null })
    }
    return inflight
  }
  return {
    async get(room) {
      const fresh = value && now() - at < ttlMs ? value : await refresh()
      return { personal: !!fresh?.rooms?.includes(String(room)), revision: fresh?.revision || 0 }
    },
    /** Last known state without a request; `known` is false before the first load. */
    peek(room) {
      if (!value && !inflight) refresh()
      return { known: !!value, personal: !!value?.rooms?.includes(String(room)), revision: value?.revision || 0 }
    },
    set(payload) {
      const profile = payload?.profile
      if (!profile) return
      value = read(profile)
      at = now()
    },
    /** Last known stored personality; null means the default (or not loaded yet). */
    personality: () => value?.personality ?? null,
    invalidate() { at = 0 },
  }
}
