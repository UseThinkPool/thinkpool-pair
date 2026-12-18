import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { askUserQuestionHookOutput } from './claude-session.mjs'

// AskUserQuestion (the agent's multiple-choice card) had a full bridge handler +
// UI but never fired: the Agent SDK only enables the tool when a `canUseTool`
// callback is present on the session options, and the bridge passed none. These
// tests lock BOTH halves of the fix so it can't silently regress to dead code:
//   1) the answer-path mapping (requestPermission result → PreToolUse decision)
//   2) the enablement wiring (canUseTool present in the session options)

// ── 1. answer path — the human's pick is fed back as the tool outcome ──
// PreToolUse can't inject a tool_result, so the handler DENIES and the deny
// reason IS what the model receives. The pick must ride in that reason.

test('answer:<pick> → deny + pick in the reason + "do not ask again"', () => {
  const out = askUserQuestionHookOutput('answer:Use Postgres, not SQLite')
  assert.equal(out.continue, true)
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse')
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny')
  const reason = out.hookSpecificOutput.permissionDecisionReason
  assert.match(reason, /Use Postgres, not SQLite/, 'the human pick is fed back to the model')
  assert.match(reason, /do not call AskUserQuestion again/i, 'stops a re-ask loop')
})

test('empty decision (dismissed) → deny + fall-back-to-prose reason', () => {
  const out = askUserQuestionHookOutput('')
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny')
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /dismissed/i)
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /prose|default/i)
})

test('broken / non-string decision (requestPermission threw or missing) → dismiss path, never throws', () => {
  for (const bad of [undefined, null, 0, {}, 'nope-no-prefix', 'answerX']) {
    const out = askUserQuestionHookOutput(bad)
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny')
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /dismissed/i, `bad input ${JSON.stringify(bad)} → dismiss`)
  }
})

test('answer: prefix with empty pick → treated as dismissal (no blank "answered —")', () => {
  const out = askUserQuestionHookOutput('answer:')
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /dismissed/i)
})

// ── 2. enablement wiring — canUseTool MUST be on the session options ──
// Its mere presence is what makes the CLI add AskUserQuestion to the toolset
// (proven empirically: bypass session tools go 29 → 32, AskUserQuestion appears,
// only when canUseTool is passed). If a refactor drops it, the tool silently
// vanishes from the model's context again and the handler above is dead code —
// with no build error to catch it. This asserts the wiring at the source level.
test('canUseTool is wired into the session options (enables AskUserQuestion)', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const src = readFileSync(join(here, 'claude-session.mjs'), 'utf8')
  // scope the check to the `opts` object handed to query()
  const optsStart = src.indexOf('const opts = {')
  assert.ok(optsStart !== -1, 'found the opts object')
  const optsBlock = src.slice(optsStart, optsStart + 4000)
  assert.match(optsBlock, /canUseTool:/, 'canUseTool present in session opts — without it AskUserQuestion is not enabled')
})
