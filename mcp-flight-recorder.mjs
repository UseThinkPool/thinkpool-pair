// Privacy-first MCP flight recorder. It retains enough operational evidence to
// diagnose a tool path (tool identity, lifecycle, timing, outcome, and sizes), but it
// intentionally never retains arguments, result bodies, prompts, or host paths.
// The recorder is runtime-agnostic because every structured runtime normalizes
// MCP activity into the common assistant/tool_result event contract.

export const MCP_FLIGHT_MAX = 200

const mcpToolUse = (event) => (Array.isArray(event?.blocks) ? event.blocks : [])
  .filter((block) => block?.type === 'tool_use' && typeof block?.name === 'string' && block.name.startsWith('mcp__'))

const safeToolName = (name) => String(name || '')
  .replace(/[^a-zA-Z0-9_-]/g, '_')
  .slice(0, 160)

const safeId = (id) => typeof id === 'string' || typeof id === 'number'
  ? String(id).slice(0, 200)
  : null

const safeSize = (value) => Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Number(value) || 0))

const serializedBytes = (value) => {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8')
  } catch {
    return 0
  }
}

// Deliberately coarse and tokenizer-neutral. Provider usage remains
// authoritative; this estimate only ranks expensive MCP paths.
const estimatedTokens = (bytes) => Math.ceil(safeSize(bytes) / 4)

export function normalizeMcpFlight (value, { max = MCP_FLIGHT_MAX } = {}) {
  const cap = Math.max(1, Math.min(MCP_FLIGHT_MAX, Number(max) || MCP_FLIGHT_MAX))
  if (!Array.isArray(value)) return []
  return value.slice(-cap).flatMap((item) => {
    if (!item || typeof item !== 'object') return []
    const toolUseId = safeId(item.toolUseId)
    const tool = safeToolName(item.tool)
    const startedAt = Number(item.startedAt)
    if (!toolUseId || !tool || !Number.isFinite(startedAt)) return []
    const inputBytes = safeSize(item.inputBytes)
    const outputBytes = safeSize(item.outputBytes)
    return [{
      toolUseId,
      tool,
      startedAt,
      finishedAt: Number.isFinite(Number(item.finishedAt)) ? Number(item.finishedAt) : null,
      durationMs: Number.isFinite(Number(item.durationMs)) ? Math.max(0, Number(item.durationMs)) : null,
      outcome: item.outcome === 'error' ? 'error' : item.outcome === 'ok' ? 'ok' : 'pending',
      // Deliberately a count only. Never persist or return argument names/values:
      // even a key can reveal a secret type or private filesystem layout.
      argumentCount: Math.max(0, Math.min(1000, Number(item.argumentCount) || 0)),
      inputBytes,
      outputBytes,
      estimatedInputTokens: estimatedTokens(inputBytes),
      estimatedOutputTokens: estimatedTokens(outputBytes),
    }]
  })
}

const argumentCount = (input) => input && typeof input === 'object' && !Array.isArray(input)
  ? Object.keys(input).length
  : input == null ? 0 : 1

/** Record an already-normalized room event, returning a bounded safe trace. */
export function recordMcpFlightEvent (flight, event, { now = Date.now(), max = MCP_FLIGHT_MAX } = {}) {
  const next = normalizeMcpFlight(flight, { max })
  for (const block of mcpToolUse(event)) {
    const toolUseId = safeId(block.id)
    const tool = safeToolName(block.name)
    if (!toolUseId || !tool) continue
    const inputBytes = serializedBytes(block.input)
    next.push({
      toolUseId,
      tool,
      startedAt: now,
      finishedAt: null,
      durationMs: null,
      outcome: 'pending',
      argumentCount: argumentCount(block.input),
      inputBytes,
      outputBytes: 0,
      estimatedInputTokens: estimatedTokens(inputBytes),
      estimatedOutputTokens: 0,
    })
  }
  if (event?.kind === 'tool_result') {
    const toolUseId = safeId(event.toolUseId)
    const item = toolUseId ? [...next].reverse().find((entry) => entry.toolUseId === toolUseId && entry.outcome === 'pending') : null
    if (item) {
      item.finishedAt = now
      item.durationMs = Number.isFinite(Number(event.durationMs)) ? Math.max(0, Number(event.durationMs)) : Math.max(0, now - item.startedAt)
      item.outcome = event.isError ? 'error' : 'ok'
      item.outputBytes = serializedBytes(event.content)
      item.estimatedOutputTokens = estimatedTokens(item.outputBytes)
    }
  }
  return normalizeMcpFlight(next, { max })
}

export function formatMcpFlight (flight, { limit = 40 } = {}) {
  const safe = normalizeMcpFlight(flight)
  const boundedLimit = Math.max(1, Math.min(100, Number(limit) || 40))
  const rows = safe.slice(-boundedLimit)
  if (!rows.length) return 'MCP flight recorder: no MCP tool calls recorded in this terminal yet. It records tool name, timing, outcome, and size-only token estimates; arguments and results are never retained.'
  const lines = rows.map((row) => {
    const elapsed = row.durationMs == null ? 'running' : `${row.durationMs}ms`
    return `${new Date(row.startedAt).toISOString()}  ${row.outcome.toUpperCase().padEnd(7)}  ${row.tool}  ${elapsed}  ~${row.estimatedInputTokens}→${row.estimatedOutputTokens} tok  args omitted (${row.argumentCount})`
  })
  return `MCP flight recorder — ${rows.length}/${safe.length} recent call${safe.length === 1 ? '' : 's'}\n` +
    'Privacy: only byte counts and coarse token estimates are added; arguments, result bodies, prompts, secrets, and host paths are never recorded.\n\n' + lines.join('\n')
}
