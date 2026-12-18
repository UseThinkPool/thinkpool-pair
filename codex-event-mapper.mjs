// codex-event-mapper.mjs — maps a Codex `codex exec --json` event stream into
// the thinkpool bridge's runtime-agnostic room-event contract (the SAME kinds
// claude-session.mjs emits). Pure logic over a sequential event stream: the
// driver (codex-session.mjs) feeds it parsed JSONL events, it calls onEvent
// with normalized events. Spec: docs/specs/2026-07-12-codex-driver.md.
//
// WHY A SEPARATE RUNTIME, NOT A TRANSLATOR (see spec §Why): Codex is itself an
// openai-native agent loop (tools + sandbox); we map its OUTPUT, we do not
// re-implement the loop or translate APIs. This keeps each runtime on its
// maker-tuned loop with no tool_use↔function-call loss.
//
// Codex item taxonomy (live capture: bridge/fixtures/codex-read-write.jsonl):
//   agent_message            → assistant { blocks:[{type:'text',text}] }
//   reasoning                → assistant { blocks:[{type:'thinking',text}] }
//   command_execution start  → assistant { blocks:[{type:'tool_use',name:'Bash',input:{command}}] }
//   command_execution done   → tool_result { toolUseId, content, isError, durationMs }
//   file_change start        → assistant { blocks:[{type:'tool_use',name:'Write'|'Edit',input:{path}}] }
//   file_change done         → tool_result
//   turn.completed (usage)   → result { subtype:'success', usage, model }
//   turn.failed / error      → error { recoverable:true } (+ result on turn.failed)
//
// G1 (stable exec path): agent_message is burst-on-completion (no per-token
// deltas). Tool activity DOES stream (item.started→item.completed). The opt-in
// App Server adapter emits item/agentMessage/delta directly and suppresses the
// completed-message duplicate before events reach this mapper.
//
// Risk: this module emits tool_use blocks with names ('Bash'/'Write'/'Edit') so
// the existing risk classifier (claude-session.classifyRisk) and room rendering
// apply unchanged. The stable exec path is observe-only; the opt-in App Server
// path routes command/file approval requests through the shared room cards.
import fs from 'node:fs'
import { CODEX_COMMAND_CATALOG } from './codex-commands.mjs'
import { normalizeEditKind, summarizeTextDiff, summarizeUnifiedDiff } from './edit-diff.mjs'
import { evidenceForToolResult } from './evidence-citations.mjs'

const safeMcpPart = (value) => String(value || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_')
const mcpToolName = (item) => `mcp__${safeMcpPart(item?.server)}__${safeMcpPart(item?.tool)}`
const webSearchQuery = (item) => item?.query || item?.action?.query || item?.action?.url || ''
const resultText = (value) => {
  if (typeof value === 'string') return value
  if (value == null) return ''
  try { return JSON.stringify(value) } catch { return String(value) }
}
// Codex uses both `message: string` and `message: { message: string }` across
// its exec/app-server error paths. Room events must keep `message` scalar: an
// object persists successfully but crashes React when that transcript replays.
const errorText = (value, fallback) => {
  if (typeof value === 'string' && value.trim()) return value
  if (value && typeof value === 'object' && typeof value.message === 'string' && value.message.trim()) return value.message
  return resultText(value) || fallback
}

export const isCodexReconnectProgress = (value) => /^\s*Reconnecting(?:\.\.\.|…)\s+\d+\s*\/\s*\d+(?:\s+\([^\n]*\))?\s*$/i
  .test(errorText(value, ''))

export class CodexEventMapper {
  /**
   * @param {{onEvent:(evt)=>void, model?:string|null, sessionId?:string|null}} opts
   */
  constructor({ onEvent, model = null, sessionId = null, fsImpl = fs, usageSnapshotForSession = () => null }) {
    this._onEvent = onEvent
    this._model = model || null
    this._sessionId = sessionId || null
    this._starts = new Map() // item.id → startMs (for durationMs)
    this._fileBefore = new Map() // item.id → [{ path, kind, content }]
    this._fs = fsImpl
    this._systemSent = false
    this._usageSnapshotForSession = usageSnapshotForSession
    this._usageBaseline = null
  }

  /** Emit a room-event; never let a consumer throw into the stream. */
  _emit(evt) { try { this._onEvent?.(evt) } catch { /* noop */ } }

  setModel(model) { this._model = model || null }

  setUsageBaseline(snapshot) { this._usageBaseline = snapshot || null }

  /** Process one parsed Codex JSONL event. */
  push(ev) {
    if (!ev || typeof ev !== 'object') return
    switch (ev.type) {
      case 'thread.started': {
        // /clear and permission-mode changes intentionally create a new native
        // thread inside the same visible lane. Attribute subsequent usage and
        // results to that new thread, never the previous one.
        this._sessionId = ev.thread_id || this._sessionId || null
        if (!this._systemSent) {
          this._systemSent = true
          // App Server has no slash-command discovery endpoint.
          // Advertise only the explicit room-supported catalog, never guessed
          // interactive-TUI commands.
          this._emit({ kind: 'system', sessionId: this._sessionId, model: this._model, commands: CODEX_COMMAND_CATALOG })
        }
        return
      }
      case 'turn.started':
        return

      case 'item.started': {
        const it = ev.item
        if (!it) return
        this._starts.set(it.id, Date.now())
        if (it.type === 'command_execution') {
          this._emit({ kind: 'assistant', blocks: [{ type: 'tool_use', id: it.id, name: 'Bash', input: { command: it.command || '' } }], parentToolUseId: null })
        } else if (it.type === 'file_change') {
          const before = (it.changes || []).map((c) => {
            const kind = normalizeEditKind(c.kind)
            let content = ''
            if (kind !== 'add' && c.path) {
              try { content = this._fs.readFileSync(c.path, 'utf8') } catch { /* missing/unreadable → empty */ }
            }
            return { path: c.path || '', kind, content, diff: typeof c.diff === 'string' ? c.diff : '' }
          })
          this._fileBefore.set(it.id, before)
        } else if (it.type === 'web_search') {
          this._emit({ kind: 'assistant', blocks: [{ type: 'tool_use', id: it.id, name: 'WebSearch', input: { query: webSearchQuery(it) } }], parentToolUseId: null })
        } else if (it.type === 'mcp_tool_call') {
          this._emit({ kind: 'assistant', blocks: [{ type: 'tool_use', id: it.id, name: mcpToolName(it), input: it.arguments || {} }], parentToolUseId: null })
        }
        // agent_message / reasoning have no item.started (burst on completion).
        return
      }

      case 'item.completed': {
        const it = ev.item
        if (!it) return
        const start = this._starts.get(it.id)
        const durationMs = start != null ? Date.now() - start : undefined
        this._starts.delete(it.id)

        if (it.type === 'agent_message') {
          this._emit({ kind: 'assistant', blocks: [{ type: 'text', text: it.text || '' }], parentToolUseId: null })
        } else if (it.type === 'reasoning') {
          this._emit({ kind: 'assistant', blocks: [{ type: 'thinking', text: it.text || '', reasoningKind: 'summary' }], parentToolUseId: null })
        } else if (it.type === 'command_execution') {
          const bad = it.exit_code != null ? it.exit_code !== 0 : false
          this._emit({ kind: 'tool_result', toolUseId: it.id, content: [{ type: 'text', text: it.aggregated_output || '' }], isError: bad, durationMs, parentToolUseId: null })
        } else if (it.type === 'file_change') {
          const started = this._fileBefore.get(it.id) || []
          this._fileBefore.delete(it.id)
          const finalChanges = Array.isArray(it.changes) && it.changes.length ? it.changes : started
          const changes = finalChanges.map((change, index) => {
            const prior = started.find((entry) => entry.path && entry.path === change.path) || started[index]
            return {
              path: change.path || prior?.path || '',
              kind: normalizeEditKind(change.kind ?? prior?.kind),
              content: prior?.content || '',
              diff: typeof change.diff === 'string' ? change.diff : (prior?.diff || ''),
            }
          })
          const edits = changes.map((c) => {
            let next = ''
            if (c.kind !== 'delete' && c.path) {
              try { next = this._fs.readFileSync(c.path, 'utf8') } catch { /* deleted/unreadable → empty */ }
            }
            const summary = summarizeUnifiedDiff(c.diff, { context: 2, maxLines: 60 })
              || summarizeTextDiff(c.content, next, { context: 2, maxLines: 60 })
            return {
              file_path: c.path,
              path: c.path,
              kind: c.kind,
              added: summary.added,
              removed: summary.removed,
              diff_preview: summary.preview,
              old_string: c.content,
              new_string: next,
            }
          })
          const first = edits[0] || { file_path: '', path: '', old_string: '', new_string: '', kind: 'update' }
          const name = edits.length > 1 ? 'MultiEdit' : first.kind === 'add' ? 'Write' : 'Edit'
          const input = name === 'MultiEdit'
            ? { edits }
            : name === 'Write'
              ? { file_path: first.file_path, path: first.path, content: first.new_string }
              : first
          this._emit({ kind: 'assistant', blocks: [{ type: 'tool_use', id: it.id, name, input }], parentToolUseId: null })
          this._emit({ kind: 'tool_result', toolUseId: it.id, content: [{ type: 'text', text: `${name === 'Write' ? 'wrote' : 'edited'} ${first.path}` }], isError: false, durationMs, parentToolUseId: null })
        } else if (it.type === 'web_search') {
          const query = webSearchQuery(it)
          this._emit({ kind: 'tool_result', toolUseId: it.id, toolInput: { query }, content: [{ type: 'text', text: query || 'search completed' }], isError: false, durationMs, parentToolUseId: null })
        } else if (it.type === 'mcp_tool_call') {
          const content = [{ type: 'text', text: it.error?.message || resultText(it.result) }]
          const evidence = evidenceForToolResult(mcpToolName(it), content)
          this._emit({ kind: 'tool_result', toolUseId: it.id, content, ...(evidence ? { evidence } : {}), isError: it.status === 'failed' || !!it.error, durationMs, parentToolUseId: null })
        }
        // plan_update remains an additive future event shape. Unknown
        // items are ignored rather than risking a malformed transcript row.
        return
      }

      case 'turn.completed': {
        const u = ev.usage || {}
        let snapshot = null
        try { snapshot = this._usageSnapshotForSession(this._sessionId) } catch { /* unreadable rollout → omit meter */ }
        const used = Number(snapshot?.context?.used)
        const max = Number(snapshot?.context?.max)
        if (Number.isFinite(used) && used >= 0 && Number.isFinite(max) && max > 0) {
          this._emit({ kind: 'usage', ctx: { used, max, pct: Math.min(100, Math.max(0, Math.round((used / max) * 100))), over: used > max, model: this._model } })
        }
        // Codex's turn.completed values are lifetime thread totals, not turn
        // deltas. Prefer the native rollout totals and subtract the pre-turn
        // baseline. A fresh thread has no baseline, so its totals equal turn 1.
        const totals = snapshot?.total || u
        const before = this._usageBaseline?.total || {}
        const totalInput = Math.max(0, (Number(totals.input_tokens) || 0) - (Number(before.input_tokens) || 0))
        const cachedInput = Math.min(totalInput, Math.max(0, (Number(totals.cached_input_tokens) || 0) - (Number(before.cached_input_tokens) || 0)))
        const out = Math.max(0, (Number(totals.output_tokens) || 0) - (Number(before.output_tokens) || 0))
        this._usageBaseline = snapshot || null
        this._emit({
          kind: 'result',
          subtype: 'success',
          sessionId: this._sessionId,
          model: this._model,
          costUsd: null,
          usage: {
            // Claude-shape fields are mutually exclusive buckets. Codex reports
            // cached_input_tokens as a subset of input_tokens, so subtract it.
            input_tokens: totalInput - cachedInput,
            cache_read_input_tokens: cachedInput,
            cache_creation_input_tokens: 0,
            output_tokens: out,
          },
          numTurns: 1,
          durationMs: undefined,
          denials: 0,
          resultText: null,
        })
        return
      }

      case 'turn.failed': {
        this._emit({ kind: 'error', message: errorText(ev.message ?? ev.error, 'codex turn failed'), recoverable: true })
        this._emit({ kind: 'result', subtype: 'error_during_execution', sessionId: this._sessionId, model: this._model, costUsd: null, usage: null, numTurns: 1, durationMs: undefined, denials: 0, resultText: null })
        return
      }

      case 'error': {
        const message = errorText(ev.message ?? ev.error, 'codex error')
        // Codex emits these while its built-in retry loop is still active. The
        // authoritative failure is turn.failed; persisting every retry as a red
        // error makes successfully recovered turns look broken forever.
        if (isCodexReconnectProgress(message)) return
        this._emit({ kind: 'error', message, recoverable: true })
        return
      }

      default:
        return
    }
  }
}
