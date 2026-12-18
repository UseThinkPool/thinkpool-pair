/* ─────────────────────────────────────────────────────────────
   sanitize-resume.test.mjs — regression guard for finding FBL-1
   (docs/specs/2026-07-07-launch-dissection-review.md).

   THE BUG: transcript-sanitize was run ONCE at factory setup, gated on
   the closure-constant `resume` param. But `runQuery` resumes on the
   MUTATED live `sessionId` — which recreateForSwitch (a /model switch)
   re-points to persistedSessionId, and the restart / bad-resume forks
   also re-point. None of those re-healed. So: abort mid-tool-call (a
   dangling tool_use persisted) → /model switch or restart → resume of the
   corrupted transcript → Anthropic 400 (H42 class) → lane wedges on every
   send.

   THE FIX: sanitizeSession() now runs inside runQuery, keyed on the live
   `sessionId`, right before the resume options are built — so EVERY
   resume path heals. It's idempotent + a no-op on clean transcripts.

   These tests drive the REAL startClaudeSession with a stubbed SDK
   `query` (mock.module), so the actual runQuery / restart lifecycle runs.
   Requires: node --test --experimental-test-module-mocks
   ───────────────────────────────────────────────────────────── */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { transcriptPath } from './transcript-sanitize.mjs'

// ── Stubbed SDK query ────────────────────────────────────────────────
// Records every query() call's resume target and plays a scripted behavior
// per call (a list of messages to yield, then optionally throw). This lets us
// drive runQuery + its auto-restart without touching the network.
const queryCalls = []
let behaviors = []

function fakeQuery({ options }) {
  const idx = queryCalls.length
  queryCalls.push({ resume: options?.resume ?? null, model: options?.model ?? null })
  const behavior = behaviors[idx] || { messages: [] }
  async function* gen() {
    for (const m of (behavior.messages || [])) yield m
    if (behavior.throw) throw behavior.throw
  }
  const it = gen()
  return {
    [Symbol.asyncIterator]() { return it },
    async return() { try { await it.return?.() } catch { /* noop */ } return { value: undefined, done: true } },
    async getContextUsage() { return null },
    async supportedModels() { return [] },
    async setModel() { /* noop */ },
    async interrupt() { /* noop */ },
    async setPermissionMode() { /* noop */ },
  }
}

mock.module('@anthropic-ai/claude-agent-sdk', { namedExports: { query: fakeQuery } })
const { startClaudeSession } = await import('./claude-session.mjs')

// ── helpers ──────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(pred, ms = 4000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) { if (pred()) return true; await sleep(20) }
  return pred()
}
function makeTmpProject() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-fbl1-'))
  return cwd
}
// Write a transcript whose only content is a dangling tool_use (aborted
// mid-tool-call): a tool_use with NO matching tool_result. Resuming this
// raw 400s on Anthropic ("tool_use ids were found without tool_result").
function writeDangling(cwd, sessionId, callId = 'call_dangling') {
  const file = transcriptPath(cwd, sessionId)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: callId, name: 'Bash', input: { command: 'ls' } }] },
  }))
  return file
}
// A transcript is "healed" once the dangling call has a paired tool_result
// somewhere (Heal 3 injects a synthetic user row carrying it).
function isHealed(file, callId = 'call_dangling') {
  let rows
  try { rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return false }
  return rows.some((r) =>
    (r.type === 'user' || r.message?.role === 'user') &&
    (r.message?.content || r.content || []).some((b) => b.type === 'tool_result' && b.tool_use_id === callId))
}

// ── TEST B (the fail-on-old / pass-on-new case) ──────────────────────
// Fresh session (resume=null → factory heal never applied to ANY id). The
// SDK init hands us a session id; a recoverable stream drop triggers the
// auto-restart, which re-enters runQuery resuming that MUTATED sessionId.
// The pre-fix code never healed it here. Assert it IS healed now.
test('FBL-1: restart re-heals the mutated sessionId the factory heal never saw', async () => {
  const cwd = makeTmpProject()
  const SID = 'sid-restart-mutated'
  const file = writeDangling(cwd, SID)
  assert.ok(!isHealed(file), 'precondition: transcript starts dangling (unhealed)')

  behaviors = [
    // call #1 (fresh, resume=null): init sets sessionId=SID, then a recoverable drop.
    { messages: [{ type: 'system', subtype: 'init', session_id: SID, model: 'claude-opus-4-8', slash_commands: [] }], throw: new Error('socket hang up') },
    // call #2 (restart, resume=SID): end cleanly — heal must have run BEFORE this.
    { messages: [] },
  ]
  queryCalls.length = 0

  const session = startClaudeSession({ cwd, resume: null, onEvent() {} })
  try {
    await waitFor(() => queryCalls.length >= 2, 4000)
    assert.equal(queryCalls.length >= 2, true, 'auto-restart re-entered runQuery (2 query calls)')
    assert.equal(queryCalls[0].resume, null, 'call #1 was a fresh open (no resume)')
    assert.equal(queryCalls[1].resume, SID, 'call #2 (restart) resumed the mutated sessionId')
    // The heal runs synchronously right before query() call #2 is built.
    assert.ok(isHealed(file), 'dangling tool_use was healed before the restart resume (FBL-1 fix)')
  } finally {
    session.end?.()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

// ── TEST A (initial-resume path still covered after moving the heal) ──
// Removing the factory-time heal must not lose the cold-open case: a session
// opened directly on a dangling transcript should heal on its first runQuery.
test('FBL-1: initial resume still heals on first runQuery (no factory heal regression)', async () => {
  const cwd = makeTmpProject()
  const SID = 'sid-initial-resume'
  const file = writeDangling(cwd, SID)
  assert.ok(!isHealed(file), 'precondition: transcript starts dangling')

  behaviors = [{ messages: [{ type: 'system', subtype: 'init', session_id: SID, model: 'claude-opus-4-8', slash_commands: [] }] }]
  queryCalls.length = 0

  const session = startClaudeSession({ cwd, resume: SID, onEvent() {} })
  try {
    await waitFor(() => queryCalls.length >= 1 && isHealed(file), 3000)
    assert.equal(queryCalls[0]?.resume, SID, 'first query resumed the initial session id')
    assert.ok(isHealed(file), 'dangling transcript healed on the initial cold open')
  } finally {
    session.end?.()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

// ── TEST C (safety: clean transcript is a byte-identical no-op) ──────
test('FBL-1: a clean transcript is left byte-identical by the resume heal', async () => {
  const cwd = makeTmpProject()
  const SID = 'sid-clean'
  const file = transcriptPath(cwd, SID)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, [
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'call_ok', name: 'Bash', input: { command: 'ls' } }] } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_ok', content: 'ok' }] } }),
  ].join('\n'))
  const before = fs.readFileSync(file, 'utf8')

  behaviors = [{ messages: [{ type: 'system', subtype: 'init', session_id: SID, model: 'claude-opus-4-8', slash_commands: [] }] }]
  queryCalls.length = 0

  const session = startClaudeSession({ cwd, resume: SID, onEvent() {} })
  try {
    await waitFor(() => queryCalls.length >= 1, 3000)
    await sleep(50)
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'clean transcript untouched (idempotent no-op)')
  } finally {
    session.end?.()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

test('Claude publishes a fatal query error only after clearing the turn busy edge', async () => {
  const cwd = makeTmpProject()
  behaviors = [{ messages: [], throw: new Error('fatal provider failure') }]
  queryCalls.length = 0
  const events = []
  let activeAtBoundary = null
  let session
  session = startClaudeSession({
    cwd,
    lazy: true,
    suggest: false,
    onEvent(event) {
      events.push(event)
      if (event.kind === 'error') activeAtBoundary = session.turnActive
    },
  })
  try {
    session.sendTurn('trigger fatal failure')
    await waitFor(() => events.some((event) => event.kind === 'error'), 3000)
    assert.equal(activeAtBoundary, false, 'the bridge must observe busy:false with the fatal error')
    assert.match(events.find((event) => event.kind === 'error').message, /fatal provider failure/)
  } finally {
    session.end?.()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})
