import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const BRIDGE = dirname(fileURLToPath(import.meta.url))
const read = (file) => readFileSync(join(BRIDGE, file), 'utf8')

// ── bridge.mjs — the ONE gate: requestRoomDecision short-circuits on spawnedBy ──
test('requestRoomDecision resolves a spawned lane BEFORE any room rule or card', () => {
  const src = read('bridge.mjs')
  assert.match(src, /import \{[^}]*\bspawnedLaneDecision\b[^}]*\} from '\.\/spawned-lane-policy\.mjs'/, 'imports the pure policy module')

  const fnAt = src.indexOf('const requestRoomDecision = async (req) => {')
  assert.ok(fnAt > -1, 'requestRoomDecision exists')
  const spawnedAt = src.indexOf('if (entry.spawnedBy) {', fnAt)
  const ruleAt = src.indexOf('allowsCodePermissionRule({', fnAt)
  const cardAt = src.indexOf('requestRoomDecisionCard(req)', fnAt)
  assert.ok(spawnedAt > -1, 'the spawned short-circuit is present')
  assert.ok(ruleAt > -1 && cardAt > -1)
  assert.ok(spawnedAt < ruleAt, 'the spawned short-circuit precedes the shared-rule lookup')
  assert.ok(spawnedAt < cardAt, 'the spawned short-circuit precedes the room card')

  const block = src.slice(fnAt, ruleAt)
  assert.match(block, /spawnedLaneDecision\(\{ req, sliceType: entry\.sliceType \}\)/, 'resolves via the pure decision')
  assert.match(block, /return decision/, 'returns the plain allow/deny')
  // Top-level regression: the gate fires on spawnedBy ONLY — no other condition
  // can turn it on, so a non-spawned lane still reaches the existing card path.
  assert.match(block, /if \(entry\.spawnedBy\) \{/)
})

test('bridge.mjs passes spawned:!!entry.spawnedBy into every runtime session', () => {
  const src = read('bridge.mjs')
  assert.match(src, /spawned: !!entry\.spawnedBy,/)
})

test('the spawned short-circuit re-asserts the catastrophic guard (OpenCode has none before requestPermission)', () => {
  const src = read('bridge.mjs')
  assert.match(src, /import \{ inspectCatastrophicTool \} from '\.\/catastrophic-command-guard\.mjs'/)
  const fnAt = src.indexOf('const requestRoomDecision = async (req) => {')
  const ruleAt = src.indexOf('allowsCodePermissionRule({', fnAt)
  const block = src.slice(fnAt, ruleAt)
  const guardAt = block.indexOf('inspectCatastrophicTool({ toolName: req?.toolName, input: req?.input, cwd: entry.cwd })')
  const decisionAt = block.indexOf('spawnedLaneDecision({ req, sliceType: entry.sliceType })')
  assert.ok(guardAt > -1, 'the catastrophic guard is consulted')
  assert.ok(guardAt < decisionAt, 'the catastrophic guard runs BEFORE the lane decision')
})

// ── bridge.mjs — Hermes ordinary lanes KEEP request_user_input (2026-12-17) ────
// The Hermes ordinary role REQUIRES request_user_input (hermes-policy.mjs minimum /
// requiredMcpTools), so withholding it from spawned workers made every spawned Hermes
// worker fail ACP startup ("Internal error") on 0.7.497. The tool stays; for a spawned
// lane its handler goes through requestRoomDecision, which denies questions with no
// card (status "dismissed").
test('Hermes request_user_input is offered to every ordinary lane, spawned or not', () => {
  const src = read('bridge.mjs')
  assert.match(src, /runtime === 'hermes' && hermesRoleFor\(\{[^}]*\}\) === 'ordinary' \? \[tool\(\s*\n\s*'request_user_input'/)
  assert.doesNotMatch(src, /=== 'ordinary' && !entry\.spawnedBy \? \[tool\(/)
  const at = src.indexOf("'request_user_input',")
  assert.match(src.slice(at, at + 2500), /await requestRoomDecision\(\{/, 'question routes through the central gate')
})

test('Hermes ordinary policy still requires request_user_input (keep both sides in sync)', () => {
  const policy = read('hermes-policy.mjs')
  assert.match(policy, /ordinary: \[[^\]]*HERMES_QUESTION_MCP_TOOL/)
})

// ── session files — every cross-post card site is gated for spawned lanes ──────
test('claude-session gates cross-post cards for spawned lanes before bypass auto-allow', () => {
  const src = read('claude-session.mjs')
  assert.match(src, /import \{ WORKER_CROSSPOST_REASON, WORKER_DECLINED_REASON, WORKER_QUESTION_REASON \} from '\.\/spawned-lane-policy\.mjs'/)
  assert.match(src, /startClaudeSession\(\{[^}]*spawned = false/s, 'accepts a spawned flag')
  const posts = src.split('post_to_')
  // post_to_terminal and post_to_session branches each carry the spawned deny.
  assert.match(src, /post_to_terminal'\) \{[\s\S]{0,1200}?if \(spawned\) \{[\s\S]{0,200}?WORKER_CROSSPOST_REASON/)
  assert.match(src, /post_to_session'\) \{[\s\S]{0,900}?if \(spawned\) \{[\s\S]{0,200}?WORKER_CROSSPOST_REASON/)
  assert.ok(posts.length >= 3)
})

test('hermes-session gates cross-post cards for spawned lanes', () => {
  const src = read('hermes-session.mjs')
  assert.match(src, /startHermesSession\(\{[\s\S]*?spawned = false/s, 'accepts a spawned flag')
  assert.match(src, /peerTool === 'post_to_terminal'[\s\S]{0,700}?if \(spawned\) return \{ outcome: \{ outcome: 'cancelled' \} \}/)
  assert.match(src, /peerTool === 'post_to_session'[\s\S]{0,700}?if \(spawned\) return \{ outcome: \{ outcome: 'cancelled' \} \}/)
})

test('antigravity-session gates cross-post cards for spawned lanes', () => {
  const src = read('antigravity-session.mjs')
  assert.match(src, /startAntigravitySession\(\{[\s\S]*?spawned = false/s, 'accepts a spawned flag')
  assert.match(src, /peerTool === 'post_to_terminal'[\s\S]{0,700}?if \(spawned\) return \{ outcome: \{ outcome: 'cancelled' \} \}/)
  assert.match(src, /peerTool === 'post_to_session'[\s\S]{0,700}?if \(spawned\) return \{ outcome: \{ outcome: 'cancelled' \} \}/)
})

// ── claude-session — AskUserQuestion denies with the worker reason for spawned ──
test('claude-session AskUserQuestion denies with the worker reason for a spawned lane', () => {
  const src = read('claude-session.mjs')
  assert.match(src, /toolName === 'AskUserQuestion'[\s\S]{0,400}?if \(spawned\) \{[\s\S]{0,200}?WORKER_QUESTION_REASON/)
})
