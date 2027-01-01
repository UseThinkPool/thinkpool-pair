/* Canonical thinkpool Code event contract.
   Keep this module browser-safe: the bridge and src/pages/code both consume it. */

import { recoveryCodeEvent } from './error-recovery.mjs'

export const EVENT_CLASS = Object.freeze({
  VOLATILE_PRESENCE: 'volatile-presence',
  REPLAYABLE_PROGRESS: 'replayable-progress',
  REPLAYABLE_COMMAND: 'replayable-command',
  DURABLE_DELIVERY_EVIDENCE: 'durable-delivery-evidence',
  UNKNOWN: 'unknown',
})

const V = EVENT_CLASS.VOLATILE_PRESENCE
const P = EVENT_CLASS.REPLAYABLE_PROGRESS
const C = EVENT_CLASS.REPLAYABLE_COMMAND
const E = EVENT_CLASS.DURABLE_DELIVERY_EVIDENCE

// Exhaustive over every kind currently emitted into a Code room, its retained log,
// or the durable __agent notification stream. `answer`/`control`/etc. are commands
// replayed by the transcript; they are not durable decision records. Pair control
// supplies actor-bound decision records and authoritative verification receipts.
// Adding a producer without adding its kind here is a test/dev error and a
// fail-closed production value.
export const CODE_EVENT_REGISTRY = Object.freeze({
  system: V,
  thinking_tokens: V,
  effort: V,
  mode: V,
  usage: V,
  suggestion: V,
  stalled: V,
  'active-status': V,
  compact: V,
  assistant_stream: V,
  models: V,
  'model-switch': V,
  capabilities: V,
  'update-available': V,

  you: P,
  assistant: P,
  tool_result: P,
  note: P,
  'profile-saved': P,
  pool: P,
  chat: P,
  whisper: P,
  'voice-brief': P,
  'voice-brief-delete': P,
  compaction: P,
  'side-started': P,
  'side-handback': P,
  recap: P,
  answer: C,
  control: C,
  'repo-search': C,
  clear: C,
  'queue-add': C,
  'queue-cancel': C,
  propose: C,
  'propose-done': C,

  result: E,
  error: E,
  mockup: E,
  image: E,
  'needs-input': E,
  'needs-resolved': E,
  continuation: E,
  'turn-done': E,
  'flow-review-receipt': E, // retired 2026-12-16; old transcripts still replay it
})

export const CODE_EVENT_KINDS = Object.freeze(Object.keys(CODE_EVENT_REGISTRY))

const strictByDefault = () =>
  typeof process !== 'undefined' && (process.env?.NODE_ENV === 'test' || process.env?.NODE_ENV === 'development')

export function classifyCodeEvent (eventOrKind, { strict = strictByDefault() } = {}) {
  const kind = typeof eventOrKind === 'string' ? eventOrKind : eventOrKind?.kind
  const eventClass = typeof kind === 'string' ? CODE_EVENT_REGISTRY[kind] : null
  if (!eventClass) {
    if (strict) throw new TypeError(`Unknown thinkpool Code event kind: ${String(kind)}`)
    return Object.freeze({ kind: kind ?? null, known: false, eventClass: EVENT_CLASS.UNKNOWN, durable: false, replayable: false, authorizes: false, completes: false })
  }
  return Object.freeze({
    kind,
    known: true,
    eventClass,
    // A replayable command is historical UI context, not a durable decision fact.
    // Only delivery evidence currently has the archive-level durability contract.
    durable: eventClass === E,
    replayable: eventClass !== V,
    // Pair control supplies actor-bound authorization. Classification alone never does.
    authorizes: false,
    // `completes` means an authority-verified outcome, not a runtime turn boundary.
    // A successful result can settle execution while remaining unverified.
    completes: false,
  })
}

// Preserve observability without copying an unregistered payload into the replay
// or archive. This is a bridge-observed delivery failure, not a claim about what
// the producer meant or a substitute for its event.
export function unknownCodeEventNotice (eventOrKind) {
  const rawKind = typeof eventOrKind === 'string' ? eventOrKind : eventOrKind?.kind
  const unknownKind = typeof rawKind === 'string' ? rawKind.slice(0, 120) : null
  return {
    kind: 'error',
    subtype: 'unknown_event',
    message: `Unrecognized Code event${unknownKind ? ` "${unknownKind}"` : ''} was rejected; this lane needs recovery.`,
    unknownKind,
  }
}

export const isKnownCodeEventKind = (kind) => Object.hasOwn(CODE_EVENT_REGISTRY, kind)

// Normalize recovery reporting before it enters the durable room log. This is a
// projection only: adapters retain their existing retry and session behavior.
export function boundedRecoveryCodeEvent(input) {
  return recoveryCodeEvent(input)
}
