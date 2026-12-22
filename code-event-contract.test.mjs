import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CODE_EVENT_KINDS, EVENT_CLASS, boundedRecoveryCodeEvent, classifyCodeEvent, unknownCodeEventNotice } from './code-event-contract.mjs'

const CURRENT_KINDS_BY_CLASS = Object.freeze({
  [EVENT_CLASS.VOLATILE_PRESENCE]: ['active-status', 'assistant_stream', 'capabilities', 'compact', 'effort', 'mode', 'model-switch', 'models', 'stalled', 'suggestion', 'system', 'thinking_tokens', 'update-available', 'usage'],
  [EVENT_CLASS.REPLAYABLE_PROGRESS]: ['assistant', 'chat', 'compaction', 'note', 'pool', 'profile-saved', 'recap', 'side-handback', 'side-started', 'tool_result', 'voice-brief', 'voice-brief-delete', 'whisper', 'you'],
  [EVENT_CLASS.REPLAYABLE_COMMAND]: ['answer', 'clear', 'control', 'propose', 'propose-done', 'queue-add', 'queue-cancel', 'repo-search'],
  [EVENT_CLASS.DURABLE_DELIVERY_EVIDENCE]: ['continuation', 'error', 'flow-review-receipt', 'image', 'mockup', 'needs-input', 'needs-resolved', 'result', 'turn-done'],
})

// This scans actual bridge producers rather than only re-listing the registry.
// Keep exclusions explicit: these are object discriminators that never enter a Code
// event stream (provider/terminal/plan-meter/file-change internals).
const NON_CODE_EVENT_KINDS = new Set([
  'agent', 'anthropic', 'custom', 'session', 'shell', 'structured', 'update', 'weekly_all', 'weekly_scoped',
  'minified',
  // Agent SDK user-message provenance (session-recap.mjs origin stamp), not a Code event.
  'human',
  // Context manifest allow-list labels are metadata, not Code event producers.
  'current_user_turn', 'room_now_delta', 'flow_slice_digest', 'approved_human_response',
])
const here = fileURLToPath(new URL('.', import.meta.url))
const producedKinds = () => readdirSync(here)
  .filter((name) => name.endsWith('.mjs') && !name.includes('.test.') && !name.startsWith('test-'))
  .flatMap((name) => [...readFileSync(join(here, name), 'utf8').matchAll(/\bkind\s*:\s*['\"]([^'\"]+)['\"]/g)].map((m) => m[1]))
  .filter((kind) => !NON_CODE_EVENT_KINDS.has(kind))

test('every declared event kind has exactly one closed class', () => {
  assert.ok(CODE_EVENT_KINDS.length >= 30, 'must observe the real producer surface, not a vacuous fixture')
  const observed = Object.fromEntries(Object.keys(CURRENT_KINDS_BY_CLASS).map((eventClass) => [eventClass, []]))
  for (const kind of CODE_EVENT_KINDS) {
    const x = classifyCodeEvent(kind, { strict: true })
    assert.notEqual(x.eventClass, EVENT_CLASS.UNKNOWN)
    observed[x.eventClass].push(kind)
    assert.equal(x.authorizes, false)
    assert.equal(x.completes, false)
  }
  for (const kinds of Object.values(observed)) kinds.sort()
  assert.deepEqual(observed, CURRENT_KINDS_BY_CLASS)
})

test('every literal event emitted by a current bridge producer is registered', () => {
  const missing = [...new Set(producedKinds())].filter((kind) => !CODE_EVENT_KINDS.includes(kind))
  assert.deepEqual(missing, [], `unregistered bridge event producer(s): ${missing.join(', ')}`)
})

test('unknown kinds fail closed in production and throw in tests/dev', () => {
  const x = classifyCodeEvent('future-unregistered-kind', { strict: false })
  assert.deepEqual({ known: x.known, durable: x.durable, replayable: x.replayable, authorizes: x.authorizes, completes: x.completes },
    { known: false, durable: false, replayable: false, authorizes: false, completes: false })
  assert.throws(() => classifyCodeEvent('future-unregistered-kind', { strict: true }), /Unknown thinkpool Code event kind/)
  const notice = unknownCodeEventNotice({ kind: 'future-unregistered-kind', secret: 'do-not-copy' })
  assert.deepEqual(notice, {
    kind: 'error',
    subtype: 'unknown_event',
    message: 'Unrecognized Code event "future-unregistered-kind" was rejected; this lane needs recovery.',
    unknownKind: 'future-unregistered-kind',
  })
  assert.equal(Object.hasOwn(notice, 'secret'), false)
})

test('bounded recovery events are durable, secret-free, and never verification receipts', () => {
  const event = boundedRecoveryCodeEvent({ runtime: 'claude', capabilityId: 'request_user_input', code: 'upstream_timeout', retryable: true, attempt: 3 })
  assert.equal(event.kind, 'needs-input')
  assert.equal(classifyCodeEvent(event).durable, true)
  assert.equal(event.verified, false)
  assert.doesNotMatch(JSON.stringify(event), /secret|token|\/tmp/i)
})
