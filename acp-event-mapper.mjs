import { evidenceForToolResult } from './evidence-citations.mjs'

const textOf = (content) => typeof content === 'string' ? content : content?.type === 'text' ? String(content.text || '') : content?.type === 'content' ? textOf(content.content) : ''
const outputText = (update) => typeof update?.rawOutput === 'string' ? update.rawOutput : (update?.content || []).map(textOf).filter(Boolean).join('\n')

export function acpToolFor(update = {}) {
  const kind = String(update.kind || '').toLowerCase()
  const raw = update.rawInput && typeof update.rawInput === 'object' ? update.rawInput : {}
  const title = String(update.title || '')
  if (kind === 'execute') return { name: 'Bash', input: { ...raw, command: raw.command || title } }
  if (kind === 'edit') return { name: title.toLowerCase().includes('write') ? 'Write' : 'Edit', input: raw }
  if (kind === 'read') return { name: 'Read', input: raw }
  if (kind === 'search') return { name: 'Grep', input: raw }
  return { name: title || 'ACPTool', input: raw }
}

export class AcpEventMapper {
  constructor({ onEvent, sessionId = null, model = null, runtime = 'acp' } = {}) { this.onEvent = onEvent; this.sessionId = sessionId; this.model = model; this.runtime = runtime; this.tools = new Map(); this.text = ''; this.thought = ''; this.textCid = null }
  emit(event) { try { this.onEvent?.(event) } catch { /* consumer isolation */ } }
  startSession({ sessionId, models, modes, commands = [] } = {}) {
    this.sessionId = sessionId || this.sessionId
    this.model = models?.currentModelId || this.model
    const list = (models?.availableModels || []).map((item) => ({ value: item.modelId, displayName: item.name || item.modelId, description: item.description || '' }))
    this.emit({ kind: 'system', sessionId: this.sessionId, model: this.model, commands, models: list, modes })
    if (list.length) this.emit({ kind: 'models', models: list, model: this.model })
  }
  push(params = {}) {
    if (params.sessionId && this.sessionId && params.sessionId !== this.sessionId) return
    const update = params.update || params
    if (update.sessionUpdate === 'agent_message_chunk') {
      const chunk = textOf(update.content); if (!chunk) return
      this.text += chunk; this.textCid ||= `${this.runtime}-stream:${this.sessionId || 'session'}:${Date.now()}`
      this.emit({ kind: 'assistant_stream', cid: this.textCid, text: this.text, streaming: true }); return
    }
    if (update.sessionUpdate === 'agent_thought_chunk') { this.thought += textOf(update.content); return }
    if (update.sessionUpdate === 'tool_call') {
      const tool = acpToolFor(update); this.tools.set(update.toolCallId, { ...update, ...tool, startedAt: Date.now() })
      this.emit({ kind: 'assistant', blocks: [{ type: 'tool_use', id: update.toolCallId, name: tool.name, input: tool.input }], parentToolUseId: null }); return
    }
    if (update.sessionUpdate === 'tool_call_update') {
      const prior = this.tools.get(update.toolCallId) || {}; const merged = { ...prior, ...update }; this.tools.set(update.toolCallId, merged)
      if (!['completed', 'failed'].includes(update.status)) return
      const tool = acpToolFor(merged); const content = [{ type: 'text', text: outputText(merged) }]; const evidence = evidenceForToolResult(tool.name, content)
      this.emit({ kind: 'tool_result', toolUseId: update.toolCallId, content, ...(evidence ? { evidence } : {}), toolInput: { ...(prior.input || {}), ...(tool.input || {}) }, isError: update.status === 'failed', durationMs: prior.startedAt ? Date.now() - prior.startedAt : undefined, parentToolUseId: null }); this.tools.delete(update.toolCallId); return
    }
    if (update.sessionUpdate === 'available_commands_update') {
      const commands = (update.availableCommands || []).map((command) => typeof command === 'string' ? command.startsWith('/') ? command : `/${command}` : { name: `/${String(command?.name || '').replace(/^\/+/, '')}`, description: String(command?.description || ''), ...(command?.input?.hint ? { inputHint: String(command.input.hint) } : {}) }).filter((item) => typeof item === 'string' ? item !== '/' : item.name !== '/')
      this.emit({ kind: 'system', sessionId: this.sessionId, model: this.model, commands }); return
    }
    if (update.sessionUpdate === 'current_mode_update') this.emit({ kind: 'mode', mode: update.currentModeId })
  }
  finishTurn({ stopReason = 'end_turn', usage = null } = {}) {
    for (const [toolCallId, tool] of this.tools) this.emit({ kind: 'tool_result', toolUseId: toolCallId, content: [{ type: 'text', text: stopReason === 'cancelled' ? '[cancelled]' : `${this.runtime} ended the turn without reporting this tool result.` }], toolInput: tool.input || undefined, isError: stopReason !== 'cancelled' && stopReason !== 'end_turn', missing: stopReason !== 'cancelled', durationMs: tool.startedAt ? Date.now() - tool.startedAt : undefined, parentToolUseId: null })
    this.tools.clear()
    const blocks = []; if (this.thought) blocks.push({ type: 'thinking', text: this.thought, reasoningKind: 'thought' }); if (this.text) blocks.push({ type: 'text', text: this.text })
    if (blocks.length) this.emit({ kind: 'assistant', blocks, parentToolUseId: null, ...(this.textCid ? { replacesCid: this.textCid } : {}) })
    this.emit({ kind: 'result', subtype: stopReason === 'cancelled' ? 'aborted' : stopReason === 'end_turn' ? 'success' : 'error_during_execution', sessionId: this.sessionId, model: this.model, costUsd: null, usage: usage ? { input_tokens: Number(usage.inputTokens) || 0, cache_read_input_tokens: Number(usage.cachedReadTokens) || 0, cache_creation_input_tokens: 0, output_tokens: (Number(usage.outputTokens) || 0) + (Number(usage.thoughtTokens) || 0) } : null, numTurns: 1, durationMs: undefined, denials: 0, resultText: this.text || null })
    this.text = ''; this.thought = ''; this.textCid = null
  }
}
