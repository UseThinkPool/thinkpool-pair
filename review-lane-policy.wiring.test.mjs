import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { structuredModeForSlice } from './runtime-registry.mjs'

const BRIDGE = dirname(fileURLToPath(import.meta.url))
const read = (file) => readFileSync(join(BRIDGE, file), 'utf8')

// ── mode: a claude review lane no longer resolves to plan ────────────────────
test('structuredModeForSlice puts claude review lanes in bypassPermissions, not plan', () => {
  assert.equal(structuredModeForSlice('claude', { sliceType: 'review', mode: 'bypassPermissions' }), 'bypassPermissions')
  assert.notEqual(structuredModeForSlice('claude', { sliceType: 'review', mode: 'bypassPermissions' }), 'plan')
  // The lane's requested/legacy mode is irrelevant: review is structural bypass.
  assert.equal(structuredModeForSlice('claude', { sliceType: 'review', mode: 'default' }), 'bypassPermissions')
})

test('structuredModeForSlice leaves Codex and Hermes review behaviour untouched', () => {
  assert.equal(structuredModeForSlice('codex', { sliceType: 'review', mode: 'bypassPermissions' }), 'review')
  assert.equal(structuredModeForSlice('codex', { flowRole: 'reviewer', mode: 'bypassPermissions' }), 'review')
  assert.equal(structuredModeForSlice('hermes', { flowRole: 'reviewer', mode: 'bypassPermissions' }), 'plan')
  // A claude NON-review lane is unchanged (builder keeps its requested mode).
  assert.equal(structuredModeForSlice('claude', { sliceType: 'feature', mode: 'bypassPermissions' }), 'bypassPermissions')
})

// ── wiring: the claude-session PreToolUse consults the allowlist before auto-allow ──
test('claude-session PreToolUse runs reviewLaneToolDecision before the auto-allow path', () => {
  const src = read('claude-session.mjs')
  assert.match(src, /import \{ reviewLaneToolDecision \} from '\.\/review-lane-policy\.mjs'/, 'imports the pure policy module')
  assert.match(src, /startClaudeSession\(\{[^}]*reviewLane = false/s, 'accepts a reviewLane flag')

  const allowlistAt = src.indexOf('reviewLaneToolDecision({ toolName, input: toolInput })')
  const autoAllowCallAt = src.indexOf('const auto = autoAllow({ toolName, input: toolInput')
  assert.ok(allowlistAt > -1, 'the PreToolUse hook calls reviewLaneToolDecision')
  assert.ok(autoAllowCallAt > -1, 'the auto-allow call path exists')
  assert.ok(allowlistAt < autoAllowCallAt, 'the allowlist decision runs BEFORE the auto-allow path')
  // It returns the hook decision directly — allow yields no card, deny blocks.
  assert.match(src, /permissionDecision: verdict\.allow \? 'allow' : 'deny'/)
})

// ── wiring: bridge.mjs marks the claude review lane ──────────────────────────
test('bridge.mjs marks a claude sliceType=review lane as reviewLane', () => {
  const src = read('bridge.mjs')
  assert.match(src, /reviewLane: runtime === 'claude' && entry\.sliceType === 'review'/)
})
