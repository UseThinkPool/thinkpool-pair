import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { appendCurrentPersonRequest, buildCheckpointFromLog, buildRecapFromLog, CURRENT_PERSON_REQUEST_MARKER, recapHasCheckpoint, RECAP_CAP, resolveCheckpointCarry } from './event-id.mjs'

const bridgeSource = readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')

// Delivery-timing wiring for the context-carry recap. bridge.mjs runs the bridge on import
// and can't be imported by a test (see event-id.mjs note), so — like flow-review-gate.wiring
// — this MIRRORS the exact three fragments the fix adds and drives them with a recording stub
// session, so a refactor that breaks the timing (sends before the input stream is consumed,
// double-fires, or drops the person's turn) trips here. The fragments pinned:
//   • respawnStructured:      carryRecap = flowSessionId ? null : buildRecapFromLog(log, RECAP_CAP)
//   • openStructured:         entry.pendingRecap = (typeof carryRecap === 'string' && carryRecap.trim()) ? carryRecap : null
//   • onEvent init-`system`:  if (system && entry.pendingRecap) { const r=entry.pendingRecap; entry.pendingRecap=null; session.sendTurn(r) }
//   • code-turn handler:      carried context is joined through appendCurrentPersonRequest,
//                             which makes the current human request explicitly authoritative.

// A recording stub of the SDK session: captures every sendTurn so we can assert what landed.
function stubSession() {
  const sent = []
  return { sent, sendTurn: (t) => sent.push(t) }
}

// respawnStructured + openStructured, reduced to the recap wiring.
function respawn(lane) {
  const carryRecap = lane.flowSessionId ? null : buildRecapFromLog(lane.log, RECAP_CAP, { reason: 'switch' })
  const entry = { session: stubSession(), pendingRecap: (typeof carryRecap === 'string' && carryRecap.trim()) ? carryRecap : null }
  return entry
}
// onEvent init-`system`.
function onSystemEvent(entry) {
  if (entry.pendingRecap) { const r = entry.pendingRecap; entry.pendingRecap = null; entry.session.sendTurn(r) }
}
// code-turn handler (the real-work send path).
function onUserTurn(entry, text) {
  let sendText = text
  const carried = []
  if (entry.pendingRecap) { carried.push(entry.pendingRecap); entry.pendingRecap = null }
  if (entry.pendingCheckpoint) { carried.push(entry.pendingCheckpoint); entry.pendingCheckpoint = null }
  if (carried.length) sendText = appendCurrentPersonRequest(carried, text)
  entry.session.sendTurn(sendText)
}

const convo = [
  { kind: 'you', text: 'add caching to the fetch layer' },
  { kind: 'assistant', blocks: [{ type: 'text', text: 'done — added an LRU in fetchClient.js' }] },
  { kind: 'you', text: 'now make the TTL configurable' },
]

test('W1 — provider switch: recap fires as the FIRST turn on init-system, exactly once', () => {
  const entry = respawn({ log: convo, flowSessionId: null })
  assert.ok(entry.pendingRecap, 'respawn armed the recap')
  // Session boots; the init `system` event arrives → recap delivered.
  onSystemEvent(entry)
  assert.equal(entry.session.sent.length, 1, 'exactly one turn sent')
  assert.match(entry.session.sent[0], /CONTEXT CARRY/, 'the first turn IS the recap')
  assert.ok(entry.session.sent[0].includes('now make the TTL configurable'), 'the live task is in the recap')
  assert.equal(entry.pendingRecap, null, 'flag cleared')
  // A second system event (e.g. a later /clear re-init) must NOT re-fire.
  onSystemEvent(entry)
  assert.equal(entry.session.sent.length, 1, 'no double-fire on a subsequent system event')
})

test('W2 — a human turn BEFORE init-system: recap prepended to that turn, one send, not two', () => {
  const entry = respawn({ log: convo, flowSessionId: null })
  onUserTurn(entry, 'actually, use a 5 minute TTL')
  assert.equal(entry.session.sent.length, 1, 'a single combined turn')
  assert.match(entry.session.sent[0], /CONTEXT CARRY/, 'recap is prepended')
  assert.ok(entry.session.sent[0].includes(CURRENT_PERSON_REQUEST_MARKER), 'authoritative current-request separator present')
  assert.ok(entry.session.sent[0].endsWith('actually, use a 5 minute TTL'), 'the human turn is appended after the recap')
  assert.equal(entry.pendingRecap, null, 'flag consumed')
  // The delayed init-system now arrives — must be a no-op (recap already delivered).
  onSystemEvent(entry)
  assert.equal(entry.session.sent.length, 1, 'init-system no-ops after the prepend consumed the recap')
})

test('W3 — flow lane switch carries NO recap (re-dispatches from artifacts, protocol untouched)', () => {
  const entry = respawn({ log: convo, flowSessionId: 'flow-abc' })
  assert.equal(entry.pendingRecap, null, 'no recap armed for a flow lane')
  onSystemEvent(entry)
  assert.equal(entry.session.sent.length, 0, 'flow lane gets no injected turn')
})

test('W4 — empty log → no recap armed, nothing injected', () => {
  const entry = respawn({ log: [], flowSessionId: null })
  assert.equal(entry.pendingRecap, null)
  onSystemEvent(entry)
  assert.equal(entry.session.sent.length, 0)
})

test('W5 — fallback compact checkpoint survives a snapshot/restart and is consumed once by the next person turn', () => {
  // This mirrors the bridge's persisted `carryRecap: entry.pendingRecap` shape.
  // The reset happens only after this value exists; a process restart therefore
  // restores the same one-shot carry rather than re-extracting from hidden state.
  const compactCarry = buildRecapFromLog(convo, RECAP_CAP, { reason: 'compact' })
  const snapshot = JSON.parse(JSON.stringify({ carryRecap: compactCarry }))
  const restored = { session: stubSession(), pendingRecap: snapshot.carryRecap }
  onUserTurn(restored, 'run the focused bridge tests now')
  assert.equal(restored.session.sent.length, 1, 'checkpoint + current request are one accepted agent turn')
  assert.match(restored.session.sent[0], /deterministic checkpoint/i)
  assert.ok(restored.session.sent[0].includes(CURRENT_PERSON_REQUEST_MARKER))
  assert.ok(restored.session.sent[0].endsWith('run the focused bridge tests now'))
  assert.equal(restored.pendingRecap, null, 'persisted carry consumed exactly once')
  onSystemEvent(restored)
  assert.equal(restored.session.sent.length, 1, 'late init cannot replay a second task')
})

test('W6 — native compaction checkpoint survives restart, waits for a person turn, then fires once', () => {
  const checkpoint = buildCheckpointFromLog(convo)
  const snapshot = JSON.parse(JSON.stringify({ carryCheckpoint: checkpoint }))
  const restored = { session: stubSession(), pendingRecap: null, pendingCheckpoint: snapshot.carryCheckpoint }

  onSystemEvent(restored)
  assert.equal(restored.session.sent.length, 0, 'native checkpoint never creates a synthetic turn')

  onUserTurn(restored, 'continue with the current task')
  assert.equal(restored.session.sent.length, 1)
  assert.match(restored.session.sent[0], /deterministic checkpoint/i)
  assert.ok(restored.session.sent[0].includes(CURRENT_PERSON_REQUEST_MARKER))
  assert.ok(restored.session.sent[0].endsWith('continue with the current task'))
  assert.equal(restored.pendingCheckpoint, null)

  onUserTurn(restored, 'one more turn')
  assert.equal(restored.session.sent[1], 'one more turn', 'checkpoint is not replayed twice')
})

test('W7 — bridge wires native checkpoints at compaction, persistence, restore, clear, and person-turn consumption', () => {
  assert.match(bridgeSource, /if \(evt\.kind === 'compaction'\) \{\s*armCompactionCheckpoint\(entry\)/)
  assert.match(bridgeSource, /carryCheckpoint: entry\.pendingCheckpoint \|\| null/)
  assert.match(bridgeSource, /carryCheckpoint: rec\.carryCheckpoint/)
  assert.match(bridgeSource, /s\.pendingCheckpoint = null/)
  assert.match(bridgeSource, /if \(s\.pendingCheckpoint\) \{ carried\.push\(s\.pendingCheckpoint\); s\.pendingCheckpoint = null \}/)
  assert.match(bridgeSource, /resolveCheckpointCarry\(recap, entry\.pendingCheckpoint\)/)
})

test('W8 — provider switch gives a generated recap sole ownership of checkpoint delivery', () => {
  const carryRecap = buildRecapFromLog(convo, RECAP_CAP)
  const carryCheckpoint = buildCheckpointFromLog(convo)
  const entry = {
    pendingRecap: carryRecap,
    pendingCheckpoint: !recapHasCheckpoint(carryRecap) ? carryCheckpoint : null,
    session: stubSession(),
  }
  onUserTurn(entry, 'continue once')
  assert.equal(entry.session.sent.length, 1)
  assert.equal(entry.session.sent[0].match(/--- deterministic checkpoint/g)?.length, 1)
  assert.equal(entry.pendingCheckpoint, null)
})

test('W9 — fallback compaction recap takes sole ownership from an older pending checkpoint', () => {
  const olderCheckpoint = buildCheckpointFromLog([{ kind: 'you', text: 'older compacted task' }])
  const fallbackRecap = buildRecapFromLog(convo, RECAP_CAP, { reason: 'compact' })
  const entry = {
    ...resolveCheckpointCarry(fallbackRecap, olderCheckpoint),
    session: stubSession(),
  }
  assert.equal(entry.pendingCheckpoint, null, 'embedded recap checkpoint supersedes older separate carry')
  onUserTurn(entry, 'continue after fallback')
  assert.equal(entry.session.sent.length, 1)
  assert.equal(entry.session.sent[0].match(/--- deterministic checkpoint/g)?.length, 1)
  assert.ok(entry.session.sent[0].endsWith('continue after fallback'))
})

test('W10 — bridge restart wires idle non-resumable history into the one-shot carry', () => {
  const restoreStart = bridgeSource.indexOf('const resumable = shouldAttemptNativeResume(rec')
  assert.ok(restoreStart >= 0)
  const restore = bridgeSource.slice(restoreStart, restoreStart + 7000)
  assert.match(restore, /const idleRestoreCarry = resolveIdleRestoreCarry\(\{/)
  assert.match(restore, /carryRecap: rec\.carryRecap,[\s\S]*resumable,[\s\S]*interrupted: wasInterrupted,[\s\S]*flowSessionId: rec\.flowSessionId,[\s\S]*log: rec\.log \|\| \[\]/)
  assert.match(restore, /carryRecap: journalRecovery \? null : \(wasInterrupted \? \(resumable \? null : recoveryRecap\) : idleRestoreCarry\)/)
})

test('W11 — bridge assigns factual framing to switch, restore, and interrupted paths', () => {
  assert.match(bridgeSource, /buildRecapFromLog\(log, RECAP_CAP, \{ reason: 'switch' \}\)/)
  // The new agent is told the fuller record exists, and how to read it.
  assert.match(buildRecapFromLog([{ kind: 'you', text: 'hi' }], RECAP_CAP, { reason: 'switch' }), /read_terminal with terminal "self" and history "conversation".*\["actions"\].*\["reasoning"\]/)
  assert.match(bridgeSource, /conversationIncludesFor\(args\?\.include, \{ reviewer: entry\.sliceType === 'review' \|\| entry\.flowRole === 'reviewer' \}\)/)
  assert.match(bridgeSource, /buildRecapFromLog\(entry\.log, RECAP_CAP, \{ reason: 'restore' \}\)/)
  assert.match(bridgeSource, /buildRecapFromLog\(entry\.log, RECAP_CAP, \{ reason: 'interrupted' \}\)/)
  assert.match(bridgeSource, /buildRecapFromLog\(rec\.log \|\| \[\], RECAP_CAP, \{ reason: 'interrupted' \}\)/)
})

// ── RECAP USES THE SAME LOGIN AS THE LANE (Maks 2026-11-28) ─────────
// The recap fork loads no settings, so a ~/.claude/settings.json
// CLAUDE_CODE_OAUTH_TOKEN must be carried over at the call site, exactly
// like claudeOneShot (0.7.472). Without it: "OAuth session expired".
test('bridge recap call carries the settings.json Claude login', () => {
  const src = bridgeSource
  const call = src.slice(src.indexOf('const result = await runNativeRecap({'), src.indexOf('humanRequested: reason ==='))
  assert.match(call, /env: withUserClaudeLogin\(\{ \.\.\.process\.env, \.\.\.\(resolveProviderEnv\(s\.provider\)/)
  assert.match(src, /import \{ claudeOneShot, withUserClaudeLogin, haikuSuggestAllowed \} from '\.\/claude-session\.mjs'/)
})
