// codex-event-mapper.test.mjs — feeds the LIVE captured Codex --json stream
// (bridge/fixtures/codex-read-write.jsonl) through the mapper and asserts the
// emitted room-events match the bridge contract. No network, no spend — the
// fixture is a frozen recording. Run: `node --test bridge/codex-event-mapper.test.mjs`
import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import url from 'node:url'
import { CodexEventMapper } from './codex-event-mapper.mjs'
import { CODEX_COMMAND_CATALOG } from './codex-commands.mjs'

const __dirname = path.dirname(url.fileURLToPath(import.meta.url))
const FIXTURE = path.join(__dirname, 'fixtures', 'codex-read-write.jsonl')
const events = fs.readFileSync(FIXTURE, 'utf8').trim().split('\n').map((l) => JSON.parse(l))

function mapAll(codexEvents, model = 'gpt-5.6-sol') {
  const out = []
  const m = new CodexEventMapper({
    onEvent: (e) => out.push(e),
    model,
    usageSnapshotForSession: () => ({
      context: { used: 48669, max: 372000 },
      total: { input_tokens: 48450, cached_input_tokens: 40960, output_tokens: 219 },
    }),
  })
  for (const ev of codexEvents) m.push(ev)
  return out
}

test('fixture loads: 11 Codex events', () => {
  assert.equal(events.length, 11)
  assert.equal(events[0].type, 'thread.started')
  assert.equal(events.at(-1).type, 'turn.completed')
})

test('maps to the bridge room-event kinds, in order', () => {
  const out = mapAll(events)
  const kinds = out.map((e) => e.kind)
  // turn.started emits nothing; turn.completed emits usage + result.
  assert.deepEqual(kinds, [
    'system',
    'assistant', // intro agent_message (text)
    'assistant', // command_execution sed (tool_use Bash)
    'tool_result',
    'assistant', // file_change note.txt (tool_use Write)
    'tool_result',
    'assistant', // command_execution od (tool_use Bash)
    'tool_result',
    'assistant', // summary agent_message (text)
    'usage',     // current context window
    'result',
  ])
})

test('system event carries sessionId + model', () => {
  const out = mapAll(events)
  const sys = out.find((e) => e.kind === 'system')
  assert.ok(sys.sessionId, 'sessionId set')
  assert.equal(sys.model, 'gpt-5.6-sol')
})

test('system event leaves shared Codex commands to the runtime-neutral catalog', () => {
  const sys = mapAll(events).find((event) => event.kind === 'system')
  assert.deepEqual(sys.commands, CODEX_COMMAND_CATALOG)
  assert.deepEqual(sys.commands, [])
})

test('a fresh native thread after clear/mode reset replaces result attribution', () => {
  const events = []
  const mapper = new CodexEventMapper({ onEvent: (event) => events.push(event), sessionId: 'thread-old' })
  mapper.push({ type: 'thread.started', thread_id: 'thread-new' })
  mapper.push({ type: 'turn.completed', usage: {} })
  assert.equal(events.find((event) => event.kind === 'system').sessionId, 'thread-new')
  assert.equal(events.find((event) => event.kind === 'result').sessionId, 'thread-new')
})

test('agent_message → assistant text block (burst, no deltas — G1)', () => {
  const out = mapAll(events)
  const texts = out.filter((e) => e.kind === 'assistant' && e.blocks?.some((b) => b.type === 'text'))
  assert.equal(texts.length, 2, 'intro + summary')
  assert.match(texts[0].blocks[0].text, /README/i)
})

test('reasoning → an honestly-labelled reasoning summary block', () => {
  const out = mapAll([
    { type: 'thread.started', thread_id: 't' },
    { type: 'item.completed', item: { id: 'r1', type: 'reasoning', text: 'Checked the provider boundary.' } },
  ])
  assert.deepEqual(out[1].blocks[0], {
    type: 'thinking',
    text: 'Checked the provider boundary.',
    reasoningKind: 'summary',
  })
})

test('command_execution → tool_use Bash + tool_result (G3, risk-reuse)', () => {
  const out = mapAll(events)
  const bashUses = out.filter((e) => e.kind === 'assistant' && e.blocks?.some((b) => b.type === 'tool_use' && b.name === 'Bash'))
  assert.equal(bashUses.length, 2, 'sed + od')
  // the command string is preserved verbatim on the tool_use input → DESTRUCTIVE
  // regex from claude-session runs on it unmodified
  assert.match(bashUses[0].blocks.find((b) => b.type === 'tool_use').input.command, /sed/)
  const tr = out.filter((e) => e.kind === 'tool_result')
  assert.equal(tr.length, 3, 'sed + note.txt + od results')
  assert.equal(tr[0].isError, false, 'sed exit 0 → not error')
})

test('file_change → tool_use Write + tool_result', () => {
  const out = mapAll(events)
  const writeUse = out.find((e) => e.kind === 'assistant' && e.blocks?.some((b) => b.type === 'tool_use' && b.name === 'Write'))
  assert.ok(writeUse, 'file_change maps to a Write tool_use')
  assert.match(writeUse.blocks.find((b) => b.type === 'tool_use').input.path, /note\.txt/)
})

test('file_change snapshots real before/after content for visible Edit diffs', () => {
  const files = new Map([['/repo/a.js', 'const a = 1\n']])
  const fsImpl = { readFileSync: (p) => { if (!files.has(p)) throw new Error('missing'); return files.get(p) } }
  const out = []
  const mapper = new CodexEventMapper({ onEvent: (e) => out.push(e), fsImpl })
  mapper.push({ type: 'item.started', item: { id: 'edit-1', type: 'file_change', changes: [{ path: '/repo/a.js', kind: { type: 'update', move_path: null } }] } })
  files.set('/repo/a.js', 'const a = 2\n')
  mapper.push({ type: 'item.completed', item: { id: 'edit-1', type: 'file_change', changes: [{ path: '/repo/a.js', kind: { type: 'update', move_path: null } }] } })
  const use = out.find((e) => e.kind === 'assistant').blocks[0]
  assert.equal(use.name, 'Edit')
  assert.equal(use.input.old_string, 'const a = 1\n')
  assert.equal(use.input.new_string, 'const a = 2\n')
  assert.equal(use.input.added, 1)
  assert.equal(use.input.removed, 1)
  assert.equal(use.input.diff_preview, '-const a = 1\n+const a = 2')
})

test('App Server file changes use the native diff when item start arrives after the patch', () => {
  const files = new Map([['/repo/a.js', 'const a = 2\n']])
  const fsImpl = { readFileSync: (path) => files.get(path) }
  const out = []
  const mapper = new CodexEventMapper({ onEvent: (event) => out.push(event), fsImpl })
  const change = {
    path: '/repo/a.js',
    kind: { type: 'update', move_path: null },
    diff: 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-const a = 1\n+const a = 2\n',
  }
  mapper.push({ type: 'item.started', item: { id: 'late-edit', type: 'file_change', changes: [change] } })
  mapper.push({ type: 'item.completed', item: { id: 'late-edit', type: 'file_change', changes: [change] } })
  const use = out.find((event) => event.kind === 'assistant').blocks[0]
  assert.equal(use.input.old_string, 'const a = 2\n', 'filesystem snapshot proves the start event was late')
  assert.equal(use.input.new_string, 'const a = 2\n')
  assert.equal(use.input.added, 1)
  assert.equal(use.input.removed, 1)
  assert.equal(use.input.diff_preview, '-const a = 1\n+const a = 2')
})

test('completed-only file changes normalize object kinds before choosing Write or Edit', () => {
  const files = new Map([['/repo/new.js', 'export const ready = true\n']])
  const reads = []
  const out = []
  const mapper = new CodexEventMapper({
    onEvent: (event) => out.push(event),
    fsImpl: {
      readFileSync: (path) => {
        reads.push(path)
        if (!files.has(path)) throw new Error('missing')
        return files.get(path)
      },
    },
  })

  mapper.push({
    type: 'item.completed',
    item: {
      id: 'write-completed-only',
      type: 'file_change',
      changes: [{ path: '/repo/new.js', kind: { type: 'add' } }],
    },
  })

  const use = out.find((event) => event.kind === 'assistant').blocks[0]
  assert.equal(use.name, 'Write')
  assert.equal(use.input.content, 'export const ready = true\n')
  assert.deepEqual(reads, ['/repo/new.js'])
})

test('mcp_tool_call preserves canonical thinkpool tool names and results', () => {
  const out = mapAll([
    { type: 'item.started', item: { id: 'm1', type: 'mcp_tool_call', server: 'thinkpool', tool: 'read_terminal', arguments: { terminal: 'abc' }, status: 'in_progress' } },
    { type: 'item.completed', item: { id: 'm1', type: 'mcp_tool_call', server: 'thinkpool', tool: 'read_terminal', arguments: { terminal: 'abc' }, result: { content: 'ok' }, status: 'completed' } },
  ])
  assert.equal(out[0].blocks[0].name, 'mcp__thinkpool__read_terminal')
  assert.deepEqual(out[0].blocks[0].input, { terminal: 'abc' })
  assert.equal(out[1].toolUseId, 'm1')
  assert.equal(out[1].isError, false)
  assert.match(out[1].content[0].text, /ok/)
})

test('turn.completed → context meter + mutually-exclusive usage buckets', () => {
  const out = mapAll(events)
  const ctx = out.at(-2)
  const res = out.at(-1)
  assert.equal(ctx.kind, 'usage')
  assert.deepEqual(ctx.ctx, { used: 48669, max: 372000, pct: 13, over: false, model: 'gpt-5.6-sol' })
  assert.equal(res.kind, 'result')
  assert.equal(res.subtype, 'success')
  // Codex cached_input_tokens → bridge cache_read_input_tokens
  assert.equal(res.usage.input_tokens, 7490, 'non-cached input excludes the cached subset')
  assert.equal(res.usage.cache_read_input_tokens, 40960, '84% cache-read survives (caching works)')
  assert.equal(res.usage.cache_creation_input_tokens, 0)
  assert.equal(res.usage.output_tokens, 219)
})

test('context uses Codex last-request telemetry, never lifetime turn.completed totals', () => {
  const out = []
  const mapper = new CodexEventMapper({
    onEvent: (e) => out.push(e),
    model: 'gpt-5.6-sol',
    sessionId: 'thread-1',
    usageSnapshotForSession: () => ({
      context: { used: 63782, max: 353400 },
      total: { input_tokens: 95_944_733, cached_input_tokens: 93_587_456, output_tokens: 127_484 },
    }),
  })
  mapper.push({ type: 'turn.completed', usage: { input_tokens: 95_944_733, cached_input_tokens: 93_587_456, output_tokens: 127_484 } })
  assert.deepEqual(out[0].ctx, { used: 63782, max: 353400, pct: 18, over: false, model: 'gpt-5.6-sol' })
})

test('result usage subtracts the pre-turn lifetime baseline', () => {
  const out = []
  const mapper = new CodexEventMapper({
    onEvent: (e) => out.push(e),
    usageSnapshotForSession: () => ({
      context: { used: 120000, max: 353400 },
      total: { input_tokens: 1_500_000, cached_input_tokens: 1_200_000, output_tokens: 25_000 },
    }),
  })
  mapper.setUsageBaseline({ total: { input_tokens: 1_000_000, cached_input_tokens: 800_000, output_tokens: 20_000 } })
  mapper.push({ type: 'turn.completed', usage: { input_tokens: 1_500_000, cached_input_tokens: 1_200_000, output_tokens: 25_000 } })
  assert.deepEqual(out.at(-1).usage, {
    input_tokens: 100_000,
    cache_read_input_tokens: 400_000,
    cache_creation_input_tokens: 0,
    output_tokens: 5_000,
  })
})

test('exit_code != 0 marks tool_result isError (error path)', () => {
  // synthetic: a command_execution that exits 1
  const synth = [
    { type: 'thread.started', thread_id: 't' },
    { type: 'item.started', item: { id: 'x', type: 'command_execution', command: 'false', status: 'in_progress' } },
    { type: 'item.completed', item: { id: 'x', type: 'command_execution', command: 'false', aggregated_output: 'err', exit_code: 1, status: 'completed' } },
    { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
  ]
  const out = mapAll(synth)
  const tr = out.find((e) => e.kind === 'tool_result')
  assert.equal(tr.isError, true)
})

test('turn.failed → error (recoverable) + result (C4 abort/crash canonicalization)', () => {
  const out = mapAll([{ type: 'turn.failed', message: 'boom' }])
  assert.equal(out[0].kind, 'error')
  assert.equal(out[0].recoverable, true)
  assert.equal(out[1].kind, 'result')
})

test('object-shaped Codex errors are flattened before transcript persistence', () => {
  const message = 'refresh token was revoked'
  const out = mapAll([
    { type: 'error', message: { message } },
    { type: 'turn.failed', error: { message } },
  ])
  const errors = out.filter((event) => event.kind === 'error')
  assert.deepEqual(errors.map((event) => event.message), [message, message])
  assert.ok(errors.every((event) => typeof event.message === 'string'))
})

test('transient reconnect progress is omitted while terminal failures remain visible', () => {
  const out = mapAll([
    { type: 'error', message: 'Reconnecting... 2/5 (stream disconnected before completion: websocket closed by server before response.completed)' },
    { type: 'error', message: { message: 'Reconnecting... 5/5' } },
    { type: 'turn.failed', error: { message: 'stream disconnected after retries' } },
  ])
  assert.deepEqual(out.map((event) => [event.kind, event.subtype || '', event.message || '']), [
    ['error', '', 'stream disconnected after retries'],
    ['result', 'error_during_execution', ''],
  ])
})

test('live Codex web_search shape renders as a WebSearch tool row', () => {
  const out = mapAll([
    { type: 'thread.started', thread_id: 't' },
    { type: 'item.started', item: { id: 'w', type: 'web_search', query: '', action: { type: 'other' } } },
    { type: 'item.completed', item: { id: 'w', type: 'web_search', query: 'https://openai.com', action: { type: 'other' } } },
  ])
  assert.equal(out[1].blocks[0].name, 'WebSearch')
  assert.equal(out[1].blocks[0].input.query, '')
  assert.equal(out[2].toolUseId, 'w')
  assert.equal(out[2].toolInput.query, 'https://openai.com')
  assert.equal(out[2].content[0].text, 'https://openai.com')
})

test('Codex web search action fields provide an immediate query preview', () => {
  const out = mapAll([
    { type: 'item.started', item: { id: 'w', type: 'web_search', action: { type: 'search', query: 'thinkpool tool pills' } } },
  ])
  assert.equal(out[0].blocks[0].input.query, 'thinkpool tool pills')
})

test('parentToolUseId always null at top level (no subagent nesting in v1)', () => {
  const out = mapAll(events)
  for (const e of out) if ('parentToolUseId' in e) assert.equal(e.parentToolUseId, null)
})
