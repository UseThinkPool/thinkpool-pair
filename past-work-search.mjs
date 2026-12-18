const MAX_QUERY = 160
const MAX_RESULTS = 8
const MAX_RECORDS = 48
const MAX_EVENTS = 800
const MAX_EXCERPT = 260
const QUESTION_WORDS = new Set('a an the and or but if of to for from in on at by with without as is are was were be been being do does did have has had can could would should will may might must we our us you your they their them it its this that these those what which who why how when where'.split(' '))

function words(text) {
  return text.toLowerCase().match(/[a-z][+#]{1,2}|[a-z0-9]+(?:[._/-][a-z0-9]+)*/g) || []
}

function stem(word) {
  if (/[._/\d-]/.test(word)) return word
  let value = word
  if (value.length > 4 && value.endsWith('ies')) value = `${value.slice(0, -3)}y`
  else if (value.length > 4 && /(?:ing|ed)$/.test(value)) {
    value = value.replace(/(?:ing|ed)$/, '')
    if (/([b-df-hj-np-rt-z])\1$/.test(value)) value = value.slice(0, -1)
  } else if (value.length > 3 && /[^s]s$/.test(value)) value = value.slice(0, -1)
  // save/saved/saving and release/released share a lightweight lexical form.
  if (value.length > 3 && value.endsWith('e')) value = value.slice(0, -1)
  return value
}

function terms(text, lexemes = words(text)) {
  return [...new Set(lexemes.flatMap((word) => /[._/-]/.test(word) ? [word, ...word.split(/[._/-]+/)] : [word])
    .filter((word) => word.length > 1 && !QUESTION_WORDS.has(word)).map(stem))]
}

function hasIdentifier(text, identifier) {
  return words(text).some((word) => word === identifier || (!/^\d+(?:\.\d+)+$/.test(identifier)
    && (word.startsWith(`${identifier}.`) || word.endsWith(`/${identifier}`) || word.includes(`/${identifier}.`))))
}
export const SECRET_VALUE = /(?:sk[_-](?:proj[_-])?[a-z0-9_-]{8,}|vck_[a-z0-9_-]{8,}|gsk_[a-z0-9_-]{8,}|AIza[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9_-]{8,}|github_pat_[a-z0-9_]{20,}|glpat-[a-z0-9_-]{8,}|x(?:ox[baprsce]|app)-[a-z0-9_-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{16}|npm_[a-z0-9]{24,}|bearer\s+[a-z0-9._-]{8,}|(?:api[_-]?key|access[_-]?token|auth(?:orization)?|token|secret)\s*[=:]\s*\S+)/i
export const PRIVATE_WORDS = /(?:system\s+prompt|hidden\s+reasoning|chain[ -]of[ -]thought|\bpassword\b|private[_ -]?key|\.env\b)/i
export const HOST_PATH = /(?:^|[\s=("'`])(?:~\/|\/(?:Users|home|var|tmp|private|workspace|etc|opt|mnt|root|Volumes)\/|[A-Za-z]:\\|\\\\)[^\s)"'`]*/i

function textContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((item) => typeof item === 'string' ? item : item?.text || '').join(' ')
}

function safeExcerpt(value) {
  if (typeof value !== 'string') return null
  const line = value.replace(/\s+/g, ' ').trim()
  if (!line || SECRET_VALUE.test(line) || PRIVATE_WORDS.test(line) || HOST_PATH.test(line)) return null
  return line.slice(0, MAX_EXCERPT)
}

function eventCandidates(event) {
  if (!event || typeof event !== 'object') return []
  if (event.kind === 'flow-review-receipt') {
    const scope = event.scope
    return [
      `Flow ${event.outcome || 'review'}: ${event.taskKey || ''}`,
      ...(event.checks || []).map((line) => `Check: ${line}`),
      ...(event.reasons || []).map((line) => `Finding: ${line}`),
      ...((scope?.changed || []).map((line) => `Edited: ${line}`)),
      ...((scope?.unexpected || []).map((line) => `Unexpected: ${line}`)),
    ]
  }
  if (event.kind === 'assistant') {
    const out = []
    for (const block of event.blocks || []) {
      if (block?.type === 'text') out.push(block.text)
      if (block?.type === 'tool_use') {
        const name = String(block.name || '')
        if (/^(?:bash|exec_command|command_execution)$/i.test(name)) {
          const command = block.input?.command ?? block.input?.cmd
          if (command) out.push(`Command: ${command}`)
        }
      }
    }
    return out
  }
  if (event.kind === 'you') return [event.text]
  if (event.kind === 'tool_result') return [`Result: ${textContent(event.content)}`]
  if (event.kind === 'result') return [event.resultText]
  return []
}

function queryParts(query) {
  const text = String(query || '').replace(/\s+/g, ' ').trim()
  if (text.length < 2 || text.length > MAX_QUERY) throw new TypeError(`past-work query must contain 2-${MAX_QUERY} characters`)
  if (SECRET_VALUE.test(text) || PRIVATE_WORDS.test(text) || HOST_PATH.test(text)) return null
  return { text, lower: text.toLowerCase(), tokens: terms(text), identifiers: words(text).filter((word) => /[._/+#-]/.test(word)) }
}

function collectPastWork(records, query, { room, broad = false } = {}) {
  const parsed = queryParts(query)
  if (!parsed || !parsed.tokens.length) return []
  const results = []
  for (const record of (Array.isArray(records) ? records : []).slice(0, MAX_RECORDS)) {
    const terminal = safeExcerpt(record?.name) || 'Unnamed terminal'
    const events = Array.isArray(record?.log) ? record.log.slice(-MAX_EVENTS) : []
    for (const event of events) {
      for (const raw of eventCandidates(event)) {
        const excerpt = safeExcerpt(raw)
        if (!excerpt) continue
        const lower = excerpt.toLowerCase()
        const lexemes = words(excerpt)
        const vocabulary = new Set(terms(excerpt, lexemes))
        const matches = parsed.tokens.filter((token) => vocabulary.has(token))
        results.push({
          room: String(room || '').trim() || 'current',
          terminal,
          terminalId: String(record?.id || '').slice(0, 80),
          ts: Number(event?.ts) || Number(record?.savedAt) || 0,
          seq: Number.isFinite(Number(event?.seq)) ? Number(event.seq) : null,
          excerpt,
          vocabulary, matches, phrase: lower.includes(parsed.lower),
          identifiers: lexemes.filter((word) => /[._/+#-]/.test(word)).sort().join(' '),
          identifiersMatch: parsed.identifiers.every((identifier) => hasIdentifier(excerpt, identifier)),
        })
      }
    }
  }
  // Corpus frequency keeps common question words and repeated templates from
  // dominating rare subject terms. Frequency is binary per bounded excerpt.
  const frequency = new Map(parsed.tokens.map((token) => [token, results.filter((item) => item.vocabulary.has(token)).length]))
  const averageLength = results.reduce((sum, item) => sum + item.vocabulary.size, 0) / (results.length || 1)
  return results.filter((item) => broad || (item.identifiersMatch
    && item.matches.length >= Math.max(1, Math.ceil(parsed.tokens.length / 2))))
    .map(({ vocabulary, matches, phrase, identifiersMatch: _identifiersMatch, ...item }) => ({
      ...item, vocabulary,
      score: matches.reduce((sum, token) => {
        const count = frequency.get(token)
        const rarity = Math.log(1 + (results.length - count + 0.5) / (count + 0.5))
        return sum + rarity * 2.2 / (1 + 1.2 * (0.25 + 0.75 * vocabulary.size / (averageLength || 1)))
      }, 0) + 2 * matches.length / parsed.tokens.length + (phrase ? 0.5 : 0),
    }))
    .sort((a, b) => b.score - a.score || b.ts - a.ts)
}

function similarExcerpt(a, b) {
  // Do not merge short facts or different filenames/version identifiers.
  if (a.identifiers !== b.identifiers) return false
  const left = a.vocabulary
  const right = b.vocabulary
  if (Math.min(left.size, right.size) < 6) return false
  const overlap = [...left].filter((word) => right.has(word)).length
  return overlap / (left.size + right.size - overlap) >= 0.85
}

function diverseSelection(ranked, selected, limit) {
  for (const item of ranked) {
    if (selected.length >= limit) break
    if (selected.includes(item) || selected.some((previous) => previous.excerpt === item.excerpt)) continue
    if (selected.filter((previous) => similarExcerpt(previous, item)).length >= 2) continue
    selected.push(item)
  }
  return selected
}

export function searchPastWork(records, query, { room, limit = MAX_RESULTS } = {}) {
  const boundedLimit = Math.max(1, Math.min(MAX_RESULTS, Number(limit) || MAX_RESULTS))
  return diverseSelection(collectPastWork(records, query, { room }), [], boundedLimit)
    .map(({ score, vocabulary, identifiers, ...result }) => result)
}

// Keep partial matches and a small recent sample for semantic matches without
// lexical overlap. The same privacy and archive bounds apply before egress.
export function shortlistPastWork(records, query, { room } = {}) {
  const ranked = collectPastWork(records, query, { room, broad: true })
  const seen = new Set()
  const unique = ranked.filter((item) => {
    if (seen.has(item.excerpt)) return false
    seen.add(item.excerpt)
    return true
  })
  const selected = diverseSelection(unique, [], 16)
  const recent = unique.filter((item) => !selected.includes(item)).sort((a, b) => b.ts - a.ts)
  diverseSelection(recent, selected, 24)
  return selected.map(({ score, vocabulary, identifiers, ...result }) => result)
}

export function formatPastWorkSearch(results, query) {
  const safeQuery = safeExcerpt(String(query || '').trim())
  if (!results.length) return safeQuery
    ? `No cited past work matched “${safeQuery}” in this room.`
    : 'No cited past work matched that privacy-filtered query in this room.'
  return results.map((result, index) => {
    const date = result.ts ? new Date(result.ts).toISOString().slice(0, 10) : 'date unavailable'
    const event = result.seq == null ? 'saved transcript' : `event ${result.seq}`
    return `${index + 1}. ${result.excerpt}\n   [Room ${result.room} · ${result.terminal} · ${date} · ${event}]`
  }).join('\n')
}
