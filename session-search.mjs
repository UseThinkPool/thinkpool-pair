const SEARCHABLE_TEXT_KINDS = new Set([
  'you',
  'chat',
  'whisper',
  'pool',
  'propose',
  'answer',
  'side-handback',
])

export function searchableSessionEventText(event) {
  if (!event || typeof event !== 'object') return ''
  if (event.kind === 'assistant') {
    return (event.blocks || [])
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim()
  }
  if (!SEARCHABLE_TEXT_KINDS.has(event.kind)) return ''
  return typeof event.text === 'string' ? event.text.trim() : ''
}

const resultOrder = (a, b) =>
  (Number(a.ts) || 0) - (Number(b.ts) || 0) ||
  String(a.termName || '').localeCompare(String(b.termName || '')) ||
  (Number(a.seq) || 0) - (Number(b.seq) || 0)

export function matchSessionEvents(terminals, query, { limit = 200 } = {}) {
  const needle = String(query || '').trim().toLocaleLowerCase()
  if (!needle) return { results: [], truncated: false }

  const matches = []
  const seen = new Set()
  for (const terminal of terminals || []) {
    const term = String(terminal?.term || '')
    if (!term) continue
    for (const [index, event] of (terminal.events || []).entries()) {
      const text = searchableSessionEventText(event)
      if (!text || !text.toLocaleLowerCase().includes(needle)) continue
      const anchor = event.cid || (Number.isSafeInteger(event.seq) ? `seq:${event.epoch || 0}:${event.seq}` : `row:${index}`)
      const key = `${term}:${anchor}`
      if (seen.has(key)) continue
      seen.add(key)
      matches.push({
        key,
        term,
        termName: terminal.termName || 'terminal',
        cid: event.cid || null,
        seq: Number.isSafeInteger(event.seq) ? event.seq : null,
        epoch: Number.isSafeInteger(event.epoch) ? event.epoch : 0,
        ts: Number(event.ts) || 0,
        kind: event.kind,
        by: event.by || null,
        text,
      })
    }
  }

  matches.sort(resultOrder)
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 200))
  return {
    results: matches.slice(0, safeLimit),
    truncated: matches.length > safeLimit,
  }
}

export function mergeSessionSearchResults(...groups) {
  const byKey = new Map()
  for (const group of groups) {
    for (const result of group || []) {
      if (!result?.key) continue
      byKey.set(result.key, { ...byKey.get(result.key), ...result })
    }
  }
  return [...byKey.values()].sort(resultOrder)
}

export function sessionSearchSnippet(text, query, radius = 50) {
  const content = String(text || '')
  const needle = String(query || '').trim()
  const index = content.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase())
  if (!needle || index < 0) {
    return { pre: content.slice(0, 140), hit: '', post: content.length > 140 ? ' …' : '' }
  }
  const start = Math.max(0, index - radius)
  const end = Math.min(content.length, index + needle.length + radius)
  return {
    pre: `${start > 0 ? '… ' : ''}${content.slice(start, index)}`,
    hit: content.slice(index, index + needle.length),
    post: `${content.slice(index + needle.length, end)}${end < content.length ? ' …' : ''}`,
  }
}
