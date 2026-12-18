import assert from 'node:assert/strict'
import test from 'node:test'
import { buildCodexPrompt } from './codex-session.mjs'
import { buildClaudeSystemPrompt } from './claude-session.mjs'
import { buildTerminalRolePrompt, buildThinkPoolTurnGuidance, THINKPOOL_DESIGN_DELIVERY_RULE, THINKPOOL_DESIGN_INTERACTION_RULE, THINKPOOL_REMOTE_ARTIFACT_ACCESS_RULE } from './thinkpool-room-prompt.mjs'

test('a fresh Codex envelope carries each complete delivery policy once', () => {
  const text = buildCodexPrompt({ text: 'Fix the API timeout.', firstTurn: true, terminalRolePrompt: buildTerminalRolePrompt() })
  for (const rule of [THINKPOOL_DESIGN_DELIVERY_RULE, THINKPOOL_DESIGN_INTERACTION_RULE, THINKPOOL_REMOTE_ARTIFACT_ACCESS_RULE]) {
    assert.equal(text.split(rule).length - 1, 1, `duplicate or missing policy: ${rule.slice(0, 65)}`)
  }
  assert.ok(Buffer.byteLength(text) < 22000, `fresh envelope: ${Buffer.byteLength(text)} bytes`)
})

test('Claude preserves the assigned review role without a blanket worker bypass instruction', () => {
  const role = buildTerminalRolePrompt({ spawnedBy: 'parent-1', spawnDepth: 1 })
  const result = buildClaudeSystemPrompt({ terminalRolePrompt: role, rolePrompt: 'Read-only review of the candidate.' })
  assert.ok(result.startsWith(role))
  assert.match(result, /Read-only review of the candidate/)
  assert.doesNotMatch(result, /workers are always autonomous in bypassPermissions/i)
  assert.doesNotMatch(result, /never plan-mode\/ExitPlanMode/i)
  assert.ok(Buffer.byteLength(result) < 2500)
})

test('ordinary follow-ups retain task authority without the full capability manual', () => {
  for (const text of ['continue', 'Thanks', 'Fix the API timeout.']) {
    const prompt = buildThinkPoolTurnGuidance({ text, promptIndex: 4 })
    assert.match(prompt, /TURN SCOPE AUTHORITY/)
    assert.ok(Buffer.byteLength(prompt) < 1400, `follow-up: ${Buffer.byteLength(prompt)} bytes`)
    assert.ok(!prompt.includes(THINKPOOL_DESIGN_DELIVERY_RULE))
  }
})

test('phone delivery guidance covers reports and does not mistake a receipt for visibility', () => {
  assert.match(THINKPOOL_REMOTE_ARTIFACT_ACCESS_RULE, /reports, documents, downloads/)
  assert.match(THINKPOOL_REMOTE_ARTIFACT_ACCESS_RULE, /private GitHub/)
  for (const text of ['Where is the report?', 'Audit report attached where', 'The attachment is missing', 'Send freely openable files']) {
    const prompt = buildThinkPoolTurnGuidance({ text, promptIndex: 4 })
    assert.match(prompt, /room-file-delivery:/, text)
    assert.match(prompt, /receipt proves upload\/emission, not user-visible delivery/, text)
    assert.match(prompt, /private GitHub/, text)
  }
})
