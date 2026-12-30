import { evidenceForToolResult } from './evidence-citations.mjs'

const textOf = (content) => {
  if (typeof content === 'string') return content
  if (content?.type === 'text') return String(content.text || '')
  if (content?.type === 'content') return textOf(content.content)
  return ''
}
const outputText = (update) => {
  if (typeof update?.rawOutput === 'string') return update.rawOutput
  const text = (update?.content || []).map(textOf).filter(Boolean).join('\n')
  if (text) return text
  if (update?.rawOutput != null) {
    try { return JSON.stringify(update.rawOutput) } catch { return String(update.rawOutput) }
  }
  return ''
}

const diffInput = (content) => {
  const diffs = (Array.isArray(content) ? content : []).filter((part) => part?.type === 'diff')
  if (!diffs.length) return null
  if (diffs.length === 1) return {
    file_path: diffs[0].path || '', path: diffs[0].path || '',
    old_string: diffs[0].oldText || '', new_string: diffs[0].newText || '',
  }
  return {
    file_path: diffs[0].path || '', path: diffs[0].path || '',
    edits: diffs.map((diff) => ({ file_path: diff.path || '', old_string: diff.oldText || '', new_string: diff.newText || '' })),
  }
}

// Hermes 1.x registers a session's MCP server as `editor_<name>_<hash>`. Rooms,
// risk rules and permission cards know the tools by their canonical name.
export const canonicalHermesToolName = (name) => String(name || '').replace(/^mcp__editor_thinkpool_[0-9a-f]+__/i, 'mcp__thinkpool__')

export function hermesToolFor(update = {}) {
  const kind = String(update.kind || '').toLowerCase()
  const title = canonicalHermesToolName(update.title)
  const raw = update.rawInput && typeof update.rawInput === 'object' ? update.rawInput : {}
  const server = String(update.server || raw.server || '')
  const tool = String(update.tool || raw.tool || raw.name || '')
  if (server === 'project-context' && tool === 'search_context_evidence') return { name: 'mcp__project-context__search_context_evidence', input: raw }
  const terminal = (update.content || []).find((part) => part?.type === 'terminal')
  const shellText = (update.content || []).map(textOf).find((text) => text.trim().startsWith('$ '))
  const location = update.locations?.[0]?.path
  if (kind === 'execute' || terminal || shellText) return { name: 'Bash', input: { ...raw, command: raw.command || shellText?.trim().slice(2) || title } }
  if (kind === 'edit') {
    const diff = diffInput(update.content)
    const name = diff?.edits ? 'MultiEdit' : title.toLowerCase().includes('write') ? 'Write' : 'Edit'
    return { name, input: { ...raw, ...(diff || {}), file_path: diff?.file_path || raw.path || location || '', path: diff?.path || raw.path || location || '' } }
  }
  if (kind === 'read') return { name: 'Read', input: { ...raw, file_path: raw.path || location || '', path: raw.path || location || '' } }
  if (kind === 'search') return { name: 'Grep', input: raw }
  if (kind === 'fetch') return { name: 'WebFetch', input: raw }
  return { name: title || 'HermesTool', input: raw }
}

export class HermesEventMapper {
  // label/idPrefix let another ACP runtime (Antigravity) reuse this mapper
  // without its transcript claiming to be Hermes.
  constructor({ onEvent, onTitle = null, sessionId = null, model = null, label = 'Hermes', idPrefix = 'hermes', toolFor = hermesToolFor } = {}) {
    this.onEvent = onEvent
    this.toolFor = toolFor
    this.label = label
    this.idPrefix = idPrefix
    this.onTitle = onTitle
    this.sessionId = sessionId
    this.model = model
    this.tools = new Map()
    this.text = ''
    this.thought = ''
    this.textCid = null
    // Segment flushes reset the live state above, but compactOutcome() and the
    // turn result need the FULL turn prose even after every segment settled at
    // a tool boundary. turnText accumulates until the turn ends.
    this.turnText = ''
    this._streamSeq = 0
  }

  _emit(event) { try { this.onEvent?.(event) } catch { /* consumer isolation */ } }

  _flushAssistantSegment() {
    const blocks = []
    if (this.thought) blocks.push({ type: 'thinking', text: this.thought, reasoningKind: 'thought' })
    if (this.text) blocks.push({ type: 'text', text: this.text })
    if (!blocks.length) return false
    this._emit({ kind: 'assistant', blocks, parentToolUseId: null, ...(this.textCid ? { replacesCid: this.textCid } : {}) })
    if (this.text) this.turnText = this.turnText ? `${this.turnText}\n${this.text}` : this.text
    this.text = ''
    this.thought = ''
    this.textCid = null
    return true
  }

  startSession({ sessionId, models, modes, commands = [] } = {}) {
    this.sessionId = sessionId || this.sessionId
    this.model = models?.currentModelId || this.model
    const list = (models?.availableModels || []).map((item) => ({ value: item.modelId, displayName: item.name || item.modelId, description: item.description || '' }))
    this._emit({ kind: 'system', sessionId: this.sessionId, model: this.model, commands, models: list, modes })
    if (list.length) this._emit({ kind: 'models', models: list, model: this.model })
  }

  push(params = {}) {
    if (params.sessionId && this.sessionId && params.sessionId !== this.sessionId) return
    const update = params.update || params
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const chunk = textOf(update.content)
        if (!chunk) return
        this.text += chunk
        this.textCid ||= `${this.idPrefix}-stream:${this.sessionId || 'session'}:${Date.now()}:${++this._streamSeq}`
        this._emit({ kind: 'assistant_stream', cid: this.textCid, text: this.text, streaming: true })
        return
      }
      case 'agent_thought_chunk': {
        const chunk = textOf(update.content)
        if (!chunk) return
        const startsThought = !this.thought
        this.thought += chunk
        // Hermes does not publish token counters while reasoning. One bounded
        // transient edge keeps the shared Working indicator alive until prose or
        // a tool arrives, without broadcasting every private-reasoning delta.
        if (startsThought) this._emit({ kind: 'active-status', message: 'model call active' })
        return
      }
      case 'tool_call': {
        // Hermes streams prose cumulatively under one cid. Settle that segment
        // before the tool event so compact tool groups retain their real
        // chronological position instead of sinking beneath the whole reply.
        this._flushAssistantSegment()
        const tool = this.toolFor(update)
        this.tools.set(update.toolCallId, { ...update, ...tool, startedAt: Date.now() })
        this._emit({ kind: 'assistant', blocks: [{ type: 'tool_use', id: update.toolCallId, name: tool.name, input: tool.input }], parentToolUseId: null })
        return
      }
      case 'tool_call_update': {
        const prior = this.tools.get(update.toolCallId) || {}
        const merged = { ...prior, ...update }
        this.tools.set(update.toolCallId, merged)
        if (!['completed', 'failed'].includes(update.status)) return
        const completedTool = this.toolFor(merged)
        const content = [{ type: 'text', text: outputText(merged) }]
        const evidence = evidenceForToolResult(completedTool.name, content)
        this._emit({
          kind: 'tool_result', toolUseId: update.toolCallId,
          content, ...(evidence ? { evidence } : {}),
          toolInput: { ...(prior.input || {}), ...(completedTool.input || {}) },
          isError: update.status === 'failed',
          durationMs: prior.startedAt ? Date.now() - prior.startedAt : undefined,
          parentToolUseId: null,
        })
        this.tools.delete(update.toolCallId)
        return
      }
      case 'usage_update': {
        const used = Number(update.used) || 0
        const max = Number(update.size) || 0
        this._emit({ kind: 'usage', ctx: { used, max, pct: max ? Math.min(100, Math.round((used / max) * 100)) : 0, over: max > 0 && used > max, model: this.model } })
        return
      }
      case 'available_commands_update':
        // ACP commands carry useful UI metadata.  Keep strings accepted for
        // older runtimes, but never flatten a native catalog on the way out.
        this._emit({ kind: 'system', sessionId: this.sessionId, model: this.model, commands: (update.availableCommands || []).map((command) => {
          if (typeof command === 'string') return command.startsWith('/') ? command : `/${command}`
          const name = String(command?.name || '').replace(/^\/+/, '')
          const hint = command?.input?.hint || command?.inputHint || command?.input_hint || ''
          return {
            name: `/${name}`,
            description: String(command?.description || ''),
            ...(hint ? { inputHint: String(hint) } : {}),
          }
        }).filter((command) => typeof command === 'string' ? command !== '/' : command.name !== '/') })
        return
      case 'current_mode_update':
        this._emit({ kind: 'mode', mode: update.currentModeId })
        return
      case 'session_info_update': {
        // Hermes auto-titles the session after its first reply. The title is
        // naming metadata, never transcript content.
        const title = typeof update.title === 'string' ? update.title.trim() : ''
        if (title) { try { this.onTitle?.(title) } catch { /* consumer isolation */ } }
        return
      }
      case 'plan': {
        this._flushAssistantSegment()
        const todos = (update.entries || []).map((entry) => ({ content: entry.content || '', activeForm: entry.content || '', status: entry.status === 'in_progress' ? 'in_progress' : entry.status === 'completed' ? 'completed' : 'pending' }))
        this._emit({ kind: 'assistant', blocks: [{ type: 'tool_use', id: `${this.idPrefix}-plan:${this.sessionId}`, name: 'TodoWrite', input: { todos } }], parentToolUseId: null })
        return
      }
      default:
        return
    }
  }

  finishTurn({ stopReason = 'end_turn', usage = null } = {}) {
    for (const [toolCallId, tool] of this.tools) {
      const cancelled = stopReason === 'cancelled'
      this._emit({
        kind: 'tool_result', toolUseId: toolCallId,
        content: [{ type: 'text', text: cancelled ? '[cancelled]' : `${this.label} ended the turn without reporting this tool result.` }],
        toolInput: tool.input || undefined,
        isError: !cancelled && stopReason !== 'end_turn',
        missing: !cancelled,
        durationMs: tool.startedAt ? Date.now() - tool.startedAt : undefined,
        parentToolUseId: null,
      })
    }
    this.tools.clear()
    this._flushAssistantSegment()
    this._emit({
      kind: 'result', subtype: stopReason === 'cancelled' ? 'aborted' : stopReason === 'end_turn' ? 'success' : 'error_during_execution',
      sessionId: this.sessionId, model: this.model, costUsd: null,
      usage: usage ? {
        input_tokens: Number(usage.inputTokens) || 0,
        cache_read_input_tokens: Number(usage.cachedReadTokens) || 0,
        cache_creation_input_tokens: 0,
        output_tokens: (Number(usage.outputTokens) || 0) + (Number(usage.thoughtTokens) || 0),
      } : null,
      numTurns: 1, durationMs: undefined, denials: 0, resultText: this.turnText || this.text || null,
    })
    this.turnText = ''
  }

  compactOutcome() {
    // /compact is handled locally by Hermes and its response is the only
    // authoritative success signal.  Do not infer a reset from a successful
    // ACP envelope: no-op and failure also return end_turn.
    const text = String(this.turnText || this.text || '')
    const hit = text.match(/Context compressed:\s*(\d+)\s*->\s*(\d+)\s*messages[\s\S]*?~?([\d,]+)\s*->\s*~?([\d,]+)\s*tokens/i)
      // Hermes 1.x wording.
      || text.match(/Compressed:\s*(\d+)\s*→\s*(\d+)\s*messages[\s\S]*?~?([\d,]+)\s*→\s*~?([\d,]+)\s*tokens/i)
    if (!hit) return null
    return {
      preMessages: Number(hit[1]), postMessages: Number(hit[2]),
      preTokens: Number(hit[3].replace(/,/g, '')), postTokens: Number(hit[4].replace(/,/g, '')),
    }
  }
}
