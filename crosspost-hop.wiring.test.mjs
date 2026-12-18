// Source-shape wiring for the cross-post hop fix (2026-12-17). Registered in
// SOURCE_SHAPE_TESTS (run-tests.mjs): these read readable bridge.mjs source, so
// they cannot run against the minified packed artifact.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const bridgeSrc = readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')

test('post_to_terminal no longer raises hop / resets budgets unconditionally before dispatch', () => {
  assert.ok(!/te\.hop = \(entry\.hop \|\| 0\) \+ 1\n\s+te\.peekCount = 0\n\s+te\.peekRosterCount = 0\n\s+te\.postCount = 0/.test(bridgeSrc))
})

test('the handler derives target busy-ness before injecting', () => {
  assert.ok(/const targetBusy = laneBusyOf\(te\) \|\| te\.session\?\.turnActive === true/.test(bridgeSrc))
})

test('a NEW injected turn records the injector as the single reply target', () => {
  assert.ok(/if \(!targetBusy\) \{[\s\S]{0,500}?te\.crossPostReplyTo = id/.test(bridgeSrc))
})

test('a human turn clears the reply-back binding', () => {
  assert.ok(/s\.crossPostReplyTo = null/.test(bridgeSrc))
})

test('the PreToolUse crossPostGate accepts the target ref so the reply rule can resolve it', () => {
  assert.ok(/crossPostGate: \(terminalRef\)/.test(bridgeSrc))
})
