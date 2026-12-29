/*
 * Claude ↔ Codex parity contract (2026-09-26): live reply streaming, safe stall
 * recovery, mid-turn steering, native images, SDK system-message liveness, rate
 * limits, per-model capability projection, and the approval classifier.
 * Drives the real claude-session lifecycle against a scripted fake SDK stream.
 */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const queries = []

function makeChannel() {
  const items = []
  let wake = null
  let done = false
  return {
    push(m) { items.push(m); if (wake) { wake(); wake = null } },
    end() { done = true; if (wake) { wake(); wake = null } },
    async *iter() {
      while (true) {
        if (items.length) { yield items.shift(); continue }
        if (done) return
        await new Promise((r) => { wake = r })
      }
    },
  }
}

function fakeQuery({ prompt, options }) {
  const out = makeChannel()
  const record = { options, prompts: [], out, aborted: false, flags: [] }
  queries.push(record)
  ;(async () => { for await (const input of prompt) record.prompts.push(input) })()
  options?.abortController?.signal?.addEventListener('abort', () => { record.aborted = true; out.end() }, { once: true })
  const iterator = out.iter()
  return {
    [Symbol.asyncIterator]() { return iterator },
    async return() { out.end(); return { done: true } },
    async getContextUsage() { return record.contextUsage ?? null },
    async supportedModels() { return record.models || [] },
    async setModel() {},
    async setPermissionMode() {},
    async interrupt() {},
    async applyFlagSettings(s) { record.flags.push(s) },
  }
}

mock.module('@anthropic-ai/claude-agent-sdk', { namedExports: { query: fakeQuery } })
const { startClaudeSession, classifyRisk, autoAllow, projectClaudeModels, CLAUDE_STALL_CONTINUATION_PROMPT } = await import('./claude-session.mjs')
const { claudeImageBlocks, sniffImageMediaType } = await import('./claude-images.mjs')
const { claudeRateLimitLine, claudeRateLimitReport, claudeApiRetryStatus } = await import('./claude-limits.mjs')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// performance.now(), not Date.now(): the stall test mocks Date, and a wait bounded by a
// frozen clock would hang a failing assertion instead of failing it.
async function waitFor(pred, ms = 3000) {
  const t0 = performance.now()
  while (performance.now() - t0 < ms) { if (pred()) return true; await sleep(5) }
  return false
}
const textOf = (blocks) => (blocks || []).filter((b) => b.type === 'text').map((b) => b.text).join('')

function open(extra = {}) {
  const events = []
  const s = startClaudeSession({ cwd: os.tmpdir(), onEvent: (e) => events.push(e), requestPermission: async () => 'allow', suggest: false, mode: 'bypassPermissions', ...extra })
  return { s, events, q: () => queries[queries.length - 1] }
}
const init = (q) => q.out.push({ type: 'system', subtype: 'init', session_id: 'sess-1', slash_commands: ['compact', 'ship'], skills: ['ship'] })

test('reply text streams live and the completed block replaces its shell in place', async () => {
  const { s, events, q } = open()
  await waitFor(() => queries.length)
  init(q())
  s.sendTurn('hello')
  const Q = q()
  Q.out.push({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_1', usage: { output_tokens: 1 } } } })
  Q.out.push({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
  Q.out.push({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } } })
  Q.out.push({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo there' } } })
  Q.out.push({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_1', content: [{ type: 'text', text: 'Hello there' }] } })
  Q.out.push({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_1', content: [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: {} }] } })
  await waitFor(() => events.some((e) => e.kind === 'assistant' && e.blocks?.[0]?.type === 'tool_use'))
  await sleep(120) // let the coalescing relay flush
  const streams = events.filter((e) => e.kind === 'assistant_stream')
  assert.ok(streams.length >= 1, 'at least one live snapshot')
  const cid = streams[0].cid
  assert.ok(streams.every((e) => e.cid === cid), 'one stable cid per block')
  assert.equal(streams.at(-1).text.startsWith('Hel'), true)
  const final = events.find((e) => e.kind === 'assistant' && textOf(e.blocks) === 'Hello there')
  assert.equal(final?.replacesCid, cid, 'completed text replaces the shell')
  const tool = events.find((e) => e.kind === 'assistant' && e.blocks?.[0]?.type === 'tool_use')
  assert.equal(tool.replacesCid, undefined, 'tool_use is not a stream replacement')
  // Durable order: the final text row precedes the tool row.
  assert.ok(events.indexOf(final) < events.indexOf(tool))
  s.end()
})

test('an interrupted turn persists its partial streamed text instead of leaving a shell', async () => {
  const { s, events, q } = open()
  await waitFor(() => queries.length)
  init(q())
  s.sendTurn('go')
  const Q = q()
  Q.out.push({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_x', usage: {} } } })
  Q.out.push({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
  Q.out.push({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } } })
  await waitFor(() => events.some((e) => e.kind === 'assistant_stream'))
  await s.abort()
  const fin = events.find((e) => e.kind === 'assistant' && e.replacesCid)
  assert.equal(textOf(fin?.blocks), 'partial')
  assert.ok(events.findIndex((e) => e.kind === 'result' && e.subtype === 'aborted') > events.indexOf(fin))
  s.end()
})

test('a message sent mid-turn steers the active turn instead of starting a new one', async () => {
  const { s, q } = open()
  await waitFor(() => queries.length)
  init(q())
  await waitFor(() => s.canSteer)
  assert.equal(s.canSteer, true)
  s.sendTurn('first task')
  assert.equal(s.turnActive, true)
  assert.equal(s.sendTurn('also do X'), true)
  await waitFor(() => q().prompts.length === 2)
  const steer = q().prompts[1]
  assert.deepEqual(steer.message.content, [{ type: 'text', text: 'also do X' }], 'plain steer, no second reminder')
  // A slash command is never folded into a turn.
  s.sendTurn('/compact')
  await waitFor(() => q().prompts.length === 3)
  s.end()
})

test('a steer that arrives after the last output keeps the lane busy across the result', async () => {
  const { s, events, q } = open()
  await waitFor(() => queries.length)
  init(q())
  s.sendTurn('task')
  q().out.push({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', content: [{ type: 'text', text: 'done' }] } })
  await waitFor(() => events.some((e) => e.kind === 'assistant'))
  await sleep(5)
  s.sendTurn('one more thing')
  q().out.push({ type: 'result', subtype: 'success', session_id: 'sess-1' })
  await waitFor(() => events.some((e) => e.kind === 'result'))
  assert.equal(s.turnActive, true, 'the SDK starts a new turn from the unconsumed steer')
  q().out.push({ type: 'result', subtype: 'success', session_id: 'sess-1' })
  await waitFor(() => events.filter((e) => e.kind === 'result').length === 2)
  assert.equal(s.turnActive, false)
  s.end()
})

test('attached images ride as native image blocks; unsupported files stay path-only', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-img-'))
  const png = path.join(dir, 'a.png')
  fs.writeFileSync(png, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'))
  const heic = path.join(dir, 'b.heic')
  fs.writeFileSync(heic, Buffer.from('000000186674797068656963000000006d696631', 'hex'))
  const { s, q } = open()
  await waitFor(() => queries.length)
  init(q())
  s.sendTurn(`look "${png}" "${heic}"`, { images: [png, heic] })
  await waitFor(() => q().prompts.length === 1)
  const blocks = q().prompts[0].message.content
  const images = blocks.filter((b) => b.type === 'image')
  assert.equal(images.length, 1)
  assert.equal(images[0].source.media_type, 'image/png')
  assert.equal(blocks[0].type, 'text')
  assert.equal(sniffImageMediaType(fs.readFileSync(heic)), null)
  assert.deepEqual(claudeImageBlocks([png], { maxBytes: 4 }), [], 'over the size cap falls back to the path')
  s.end()
})

test('non-init system messages are liveness only; api_retry surfaces transient status', async () => {
  const { s, events, q } = open()
  await waitFor(() => queries.length)
  init(q())
  await waitFor(() => events.some((e) => e.kind === 'system'))
  const systemsBefore = events.filter((e) => e.kind === 'system').length
  s.sendTurn('work')
  q().out.push({ type: 'system', subtype: 'task_started', session_id: 'sess-1' })
  q().out.push({ type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 10, retry_delay_ms: 8000, error_status: 529, session_id: 'sess-1' })
  q().out.push({ type: 'tool_progress', tool_use_id: 't', tool_name: 'Bash', elapsed_time_seconds: 30, parent_tool_use_id: null })
  await waitFor(() => events.some((e) => e.kind === 'active-status'))
  await sleep(20)
  assert.equal(events.filter((e) => e.kind === 'system').length, systemsBefore, 'catalog is not re-emitted mid-turn')
  assert.equal(events.find((e) => e.kind === 'active-status').message, 'API overloaded · retrying in 8s (attempt 2/10)')
  s.end()
})

test('rate-limit events are kept for /credits and announced only when they matter', async () => {
  const { s, events, q } = open()
  await waitFor(() => queries.length)
  init(q())
  q().out.push({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.2 } })
  await waitFor(() => s.rateLimit)
  assert.equal(events.filter((e) => e.kind === 'note').length, 0)
  q().out.push({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.91 } })
  await waitFor(() => events.some((e) => e.kind === 'note'))
  assert.match(events.find((e) => e.kind === 'note').text, /^Claude weekly limit nearly reached · 91% used/)
  assert.match(claudeRateLimitReport(s.rateLimit), /^Claude weekly limit · nearly reached · 91% used/)
  s.end()
})

test('fast mode follows the SDK model catalog and live-applies through flag settings', async () => {
  const { s, q } = open({ model: 'opus' })
  await waitFor(() => queries.length)
  q().models = [
    { value: 'opus', displayName: 'Opus 5.5', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], supportsEffort: true, supportsFastMode: true },
    { value: 'haiku', displayName: 'Haiku 4.5' },
    { value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', supportedEffortLevels: ['low', 'medium', 'high', 'max'], supportsEffort: true },
  ]
  init(q())
  await waitFor(() => s.models.length === 3)
  assert.equal(s.supportsFastMode, true)
  assert.deepEqual(s.effortLevels, ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.equal(s.setServiceTier('fast'), true)
  await waitFor(() => q().flags.length)
  assert.deepEqual(q().flags[0], { fastMode: true })
  assert.equal(s.serviceTier, 'fast')
  await s.setModel('haiku')
  assert.equal(s.serviceTier, 'default', 'a model without fast mode turns it off')
  assert.deepEqual(s.effortLevels, [])
  s.end()
})

test('stall after output continues from state; a stall with a tool in flight does not continue', { timeout: 20_000 }, async () => {
  mock.timers.enable({ apis: ['setInterval', 'Date'] })
  try {
    const { s, events, q } = open()
    await waitFor(() => queries.length)
    init(q())
    s.sendTurn('deploy it')
    q().out.push({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'ls' } }] } })
    q().out.push({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }] } })
    await waitFor(() => events.some((e) => e.kind === 'tool_result'))
    const before = queries.length
    mock.timers.tick(301_000)
    await waitFor(() => queries.length > before && queries.at(-1).prompts.length === 1)
    const pushed = queries.at(-1).prompts[0].message.content[0].text
    assert.equal(pushed, CLAUDE_STALL_CONTINUATION_PROMPT, 'continuation, never the original prompt')
    assert.equal(queries.at(-1).options.resume, 'sess-1', 'resumes the live transcript')
    assert.ok(events.some((e) => e.kind === 'error' && /continuing from the current state/.test(e.message)))
    s.end()

    const b = open()
    await waitFor(() => queries.length > before + 1)
    init(b.q())
    b.s.sendTurn('run the long thing')
    b.q().out.push({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm2', content: [{ type: 'tool_use', id: 'tu_2', name: 'Bash', input: { command: 'sleep 999' } }] } })
    await waitFor(() => b.events.some((e) => e.kind === 'assistant'))
    const count = queries.length
    mock.timers.tick(301_000)
    await waitFor(() => b.events.some((e) => e.kind === 'result' && e.subtype === 'aborted'))
    assert.ok(b.events.some((e) => e.kind === 'error' && /tool was still running/.test(e.message)))
    await waitFor(() => queries.length > count)
    await sleep(30)
    assert.equal(queries.at(-1).prompts.length, 0, 'nothing is pushed while a side effect is uncertain')
    b.s.end()
  } finally {
    mock.timers.reset()
  }
})

test('approval classifier: checklist and read-only room tools never card', () => {
  assert.equal(classifyRisk('TodoWrite', { todos: [] }), 'low')
  for (const name of ['search_past_work', 'list_briefs', 'search_briefs', 'read_brief', 'read_profile', 'update_profile', 'propose_profile', 'read_mcp_flight_recorder', 'project_intelligence', 'read_review_file']) {
    assert.equal(classifyRisk(`mcp__thinkpool__${name}`, {}), 'low', name)
    assert.equal(autoAllow({ toolName: `mcp__thinkpool__${name}`, input: {}, mode: 'default' }), true, name)
  }
  assert.equal(classifyRisk('mcp__thinkpool__post_to_session', {}), 'medium')
  assert.equal(classifyRisk('mcp__other__search_past_work', {}), 'medium', 'only the thinkpool namespace')
  assert.equal(classifyRisk('mcp__other__update_profile', {}), 'medium', 'profile saves are trusted only from the thinkpool server')
  assert.equal(classifyRisk('mcp__other__propose_profile', {}), 'medium', 'profile offers are trusted only from the thinkpool server')
  assert.equal(classifyRisk('Write', { file_path: 'x' }), 'medium')
})

// Captured reading (forced 400k window) from a resumed copy of room aa9dac33's
// session with SDK 0.3.354; the live room terminal was not disturbed.
const CAPTURED_400K = {
  totalTokens: 366_511,
  maxTokens: 400_000,
  rawMaxTokens: 400_000,
  autoCompactThreshold: 367_000,
  isAutoCompactEnabled: true,
  autocompactSource: 'env',
  autoWindowAhead: null,
  percentage: 92,
  model: 'claude-opus-5-6',
}

test('context usage is measured against autoCompactThreshold at turn end', async () => {
  const { s, events, q } = open()
  await waitFor(() => queries.length)
  const Q = q()
  Q.contextUsage = CAPTURED_400K
  init(Q)
  s.sendTurn('hi')
  Q.out.push({ type: 'result', subtype: 'success', session_id: 'sess-1', total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } })
  await waitFor(() => events.some((e) => e.kind === 'usage' && e.ctx))
  const usage = events.findLast((e) => e.kind === 'usage' && e.ctx)
  assert.deepEqual(usage.ctx, {
    used: 366_511, max: 367_000, pct: 100, model: 'claude-opus-5-6', autoCompact: true,
  })
  s.end()
})

test('context usage is refreshed against the compaction threshold after compaction', async () => {
  const { s, events, q } = open()
  await waitFor(() => queries.length)
  const Q = q()
  Q.contextUsage = { ...CAPTURED_400K, totalTokens: 24_620, percentage: 6 }
  init(Q)
  s.sendTurn('hi')
  Q.out.push({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 366_511, post_tokens: 24_620 } })
  await waitFor(() => events.some((e) => e.kind === 'usage' && e.ctx))
  const usage = events.findLast((e) => e.kind === 'usage' && e.ctx)
  assert.deepEqual(usage.ctx, {
    used: 24_620, max: 367_000, pct: 7, model: 'claude-opus-5-6', autoCompact: true,
  })
  const compaction = events.find((e) => e.kind === 'compaction')
  assert.deepEqual([compaction.preTokens, compaction.postTokens], [366_511, 24_620], 'the room can say the size before and after')
  s.end()
})

test('model projection keeps per-model efforts and fast mode', () => {
  const out = projectClaudeModels([
    { value: 'opus', displayName: 'Opus 5.5', supportedEffortLevels: ['low', 'high', 'bogus'], supportsEffort: true, supportsFastMode: true },
    { value: 'haiku', displayName: 'Haiku 4.5' },
    { value: 'x', displayName: 'X', supportsEffort: true },
  ])
  assert.deepEqual(out[0], { value: 'opus', displayName: 'Opus 5.5', description: undefined, efforts: ['low', 'high'], serviceTiers: ['default', 'fast'] })
  assert.deepEqual(out[1].efforts, [])
  assert.equal('efforts' in out[2], false, 'unknown level list stays unknown')
  assert.equal(claudeRateLimitLine({ status: 'allowed' }), null)
  assert.equal(claudeApiRetryStatus({ attempt: 1, error_status: null }), 'connection problem · retrying (attempt 1)')
})

test('review lanes: OS sandbox reaches the SDK and makes non-destructive Bash card-free', async () => {
  const sandbox = { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, filesystem: { denyWrite: ['/tmp/slice'] } }
  const asked = []
  const gate = () => ({ allow: true, reason: 'ok' })
  const a = open({ mode: 'plan', reviewGate: gate, sandbox, requestPermission: async (r) => { asked.push(r.toolName); return 'deny' } })
  await waitFor(() => queries.at(-1)?.options?.sandbox)
  const hookA = queries.at(-1).options.hooks.PreToolUse[0].hooks[0]
  assert.deepEqual(queries.at(-1).options.sandbox, sandbox)
  const ok = await hookA({ tool_name: 'Bash', tool_input: { command: 'npm test' } })
  assert.equal(ok.hookSpecificOutput.permissionDecision, 'allow')
  const rm = await hookA({ tool_name: 'Bash', tool_input: { command: 'rm -rf build' } })
  assert.equal(rm.hookSpecificOutput.permissionDecision, 'deny', 'destructive Bash still goes to a human')
  a.s.end()

  const b = open({ mode: 'plan', reviewGate: gate, requestPermission: async (r) => { asked.push(r.toolName); return 'deny' } })
  await waitFor(() => queries.at(-1) && queries.at(-1).options?.sandbox === undefined)
  const hookB = queries.at(-1).options.hooks.PreToolUse[0].hooks[0]
  const carded = await hookB({ tool_name: 'Bash', tool_input: { command: 'npm test' } })
  assert.equal(carded.hookSpecificOutput.permissionDecision, 'deny', 'without the sandbox the card path is unchanged')
  assert.deepEqual(asked, ['Bash', 'Bash'])
  b.s.end()
})
