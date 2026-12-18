import { compactEvidenceEnvelope } from './evidence-compact.mjs'

/* Browser-safe structured-event bounding shared by the bridge broadcast path and
   the web client's persisted reload snapshot. Large Codex/Claude tool payloads
   must remain recognisable (tool name + a useful preview), but must never turn a
   replay frame or tx: seed row into a multi-megabyte hydration dependency. */

export const STRUCTURED_EVENT_CAP = 80000
// 14 × the 150KB replay-frame budget: the largest complete rolling window the
// transport can deliver without trimming. Older events remain in the JSONL archive.
export const STRUCTURED_LOG_BYTE_CAP = 2100000

const sizeOf = (value) => {
  try { return JSON.stringify(value).length } catch { return Infinity }
}

const clipString = (value, limit) => {
  if (value.length <= limit) return value
  return `${value.slice(0, limit)}\n…[truncated ${value.length - limit} bytes]`
}

function compactValue(value, budget, depth = 0) {
  if (sizeOf(value) <= budget) return value
  if (typeof value === 'string') return clipString(value, Math.max(80, budget - 80))
  if (value == null || typeof value !== 'object') return value
  if (depth >= 4) return '[nested value omitted — too large]'

  if (Array.isArray(value)) {
    const out = []
    const limit = Math.min(value.length, 8)
    const per = Math.max(240, Math.floor((budget - 180) / Math.max(1, limit)))
    for (let i = 0; i < limit; i++) out.push(compactValue(value[i], per, depth + 1))
    if (value.length > limit) out.push(`…[${value.length - limit} more items omitted]`)
    return out
  }

  const entries = Object.entries(value)
  const out = {}
  const limit = Math.min(entries.length, 16)
  const per = Math.max(240, Math.floor((budget - 180) / Math.max(1, limit)))
  for (let i = 0; i < limit; i++) {
    const [key, nested] = entries[i]
    out[key] = compactValue(nested, per, depth + 1)
  }
  if (entries.length > limit) out._omitted = `${entries.length - limit} more fields`
  return out
}

function compactBlock(block, budget) {
  if (!block || typeof block !== 'object') return compactValue(block, budget)
  if (sizeOf(block) <= budget) return block
  if (block.type === 'image') {
    return { type: 'text', text: '[image omitted from replay — open the live session to view]' }
  }
  const out = {}
  for (const key of ['type', 'id', 'name', 'tool_use_id']) if (block[key] != null) out[key] = block[key]
  // A replay needs the tool identity and a useful preview, not a second full copy
  // of a giant patch/result that already lives in the durable archive.
  const payloadBudget = Math.min(block.type === 'tool_use' ? 12000 : 20000, Math.max(500, budget - 600))
  if (typeof block.text === 'string') out.text = clipString(block.text, payloadBudget)
  if (block.input != null) out.input = compactValue(block.input, payloadBudget, 1)
  if (block.content != null) out.content = compactValue(block.content, payloadBudget, 1)
  if (!('text' in out) && !('input' in out) && !('content' in out)) out.text = `[${block.type || 'content'} omitted — too large]`
  return out
}

export function boundStructuredEvent(event, cap = STRUCTURED_EVENT_CAP) {
  if (!event || typeof event !== 'object' || sizeOf(event) <= cap) return event

  const out = { ...event, _bounded: true }
  if (out.evidence) out.evidence = compactEvidenceEnvelope(out.evidence, 0)
  const stringBudget = Math.min(12000, Math.max(1000, Math.floor(cap / 4)))
  for (const key of ['text', 'output', 'stdout', 'stderr', 'input']) {
    if (typeof out[key] === 'string') out[key] = clipString(out[key], stringBudget)
  }
  if (typeof out.content === 'string') out.content = clipString(out.content, stringBudget)
  else if (Array.isArray(out.content)) {
    const per = Math.max(900, Math.floor((cap - 2000) / Math.max(1, Math.min(out.content.length, 8))))
    out.content = out.content.slice(0, 8).map(block => compactBlock(block, per))
    if (event.content.length > 8) out.content.push({ type: 'text', text: `…[${event.content.length - 8} more blocks omitted]` })
  }
  if (Array.isArray(out.blocks)) {
    const per = Math.max(900, Math.floor((cap - 2000) / Math.max(1, Math.min(out.blocks.length, 8))))
    out.blocks = out.blocks.slice(0, 8).map(block => compactBlock(block, per))
    if (event.blocks.length > 8) out.blocks.push({ type: 'text', text: `…[${event.blocks.length - 8} more blocks omitted]` })
  }

  if (sizeOf(out) <= cap) return out

  // Hard fallback: retain ordering/dedup identity and recognisable tool blocks.
  const identity = {}
  for (const key of ['kind', 'seq', 'cid', 'ts', 'term', 'toolUseId', 'isError', 'by', 'crosspost', 'relaySourceName']) {
    if (out[key] != null) identity[key] = out[key]
  }
  if (out.evidence) identity.evidence = compactEvidenceEnvelope(out.evidence, 0)
  if (Array.isArray(out.blocks)) identity.blocks = out.blocks.slice(0, 4).map(block => compactBlock(block, 6000))
  else if (Array.isArray(out.content)) identity.content = out.content.slice(0, 4).map(block => compactBlock(block, 6000))
  else if (typeof out.content === 'string') identity.content = clipString(out.content, 12000)
  else if (typeof out.text === 'string') identity.text = clipString(out.text, 12000)
  identity._bounded = true
  identity._notice = 'Large tool payload truncated for fast transcript hydration'
  return identity
}

export function boundStructuredLog(events, {
  eventCap = STRUCTURED_EVENT_CAP,
  byteCap = STRUCTURED_LOG_BYTE_CAP,
  countCap = 2000,
} = {}) {
  if (!Array.isArray(events) || !events.length) return []
  const bounded = events.slice(-countCap).map((event) => boundStructuredEvent(event, eventCap))
  let bytes = 0
  let start = bounded.length
  while (start > 0) {
    const size = sizeOf(bounded[start - 1]) + 1
    if (start < bounded.length && bytes + size > byteCap) break
    bytes += size
    start--
  }
  return start === 0 ? bounded : bounded.slice(start)
}
