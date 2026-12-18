// A continuation is a durable-safe control projection, never a provider
// transcript or a command to start a new native turn.

import { isSecretFreeRoomPayload, runtimeSupportsCapability } from './runtime-contract.mjs'

const STATES = new Set(['waiting_for_human', 'resumable', 'canceled', 'terminal'])
const RESUME_KINDS = new Set(['human_response', 'approval', 'redispatch', 'reconnect'])
const EXECUTION = new Set(['Working', 'Done', 'Failed', 'Canceled'])
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,159}$/
const dispatchers = new WeakSet()

const canonical = (value) => {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]))
  return value
}
const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))
const safeId = (value) => typeof value === 'string' && SAFE_ID.test(value)
const denied = (code) => Object.freeze({ ok: false, code })
const clone = (value) => {
  const freeze = (node) => {
    if (node && typeof node === 'object') {
      for (const child of Object.values(node)) freeze(child)
      Object.freeze(node)
    }
    return node
  }
  return freeze(canonical(value))
}

export function isSafeContinuationProjection (record) {
  if (!record || typeof record !== 'object' || Array.isArray(record) || record.version !== 1 || !safeId(record.id) || !safeId(record.laneRef) || !safeId(record.roomCode) || !safeId(record.authorityRef)) return false
  if (!runtimeSupportsCapability(record.runtime, record.capabilityId) || !STATES.has(record.state) || record.verification !== 'unverified') return false
  if (record.resumeKind != null && !RESUME_KINDS.has(record.resumeKind)) return false
  if (record.resumeRef != null && (!record.resumeRef || typeof record.resumeRef !== 'object' || !safeId(record.resumeRef.type) || !safeId(record.resumeRef.id))) return false
  if (!['canceled', 'terminal'].includes(record.state) && (!record.resumeKind || !record.resumeRef)) return false
  if (!record.executionBoundary || !EXECUTION.has(record.executionBoundary.state) || !record.executionBoundary.eventRef || !isSecretFreeRoomPayload(record.executionBoundary.eventRef, 2048)) return false
  if (record.expiresAt != null && (!Number.isSafeInteger(record.expiresAt) || record.expiresAt <= 0)) return false
  return isSecretFreeRoomPayload(record, 8192)
}

export function createContinuationDispatcher ({ roomCode, authorityRef, now = () => Date.now() } = {}) {
  if (!safeId(roomCode) || !safeId(authorityRef) || typeof now !== 'function') throw new TypeError('Invalid continuation dispatcher authority')
  const records = new Map()
  const dispatcher = {
    create (record) {
      const next = { ...record, version: 1, roomCode, authorityRef, verification: 'unverified' }
      if (!isSafeContinuationProjection(next)) return denied('invalid_continuation')
      const prior = records.get(next.id)
      if (prior) return same(prior, next) ? Object.freeze({ ok: true, code: 'idempotent', record: prior }) : denied('continuation_conflict')
      const frozen = clone(next)
      records.set(frozen.id, frozen)
      return Object.freeze({ ok: true, code: 'created', record: frozen })
    },
    consume ({ id, roomCode: consumeRoom, authorityRef: consumeAuthority, control } = {}) {
      const record = records.get(id)
      if (!record) return denied('unknown_continuation')
      if (consumeRoom !== roomCode || consumeAuthority !== authorityRef) return denied('continuation_authority_mismatch')
      if (record.state === 'canceled') return denied('continuation_canceled')
      if (record.state === 'terminal') return denied('continuation_terminal')
      if (record.expiresAt != null && now() > record.expiresAt) return denied('continuation_stale')
      if (!control || control.authorized !== true || control.roomCode !== roomCode || control.authorityRef !== authorityRef || !same(control.resumeRef, record.resumeRef)) return denied('continuation_control_unverified')
      // The adapter must explicitly act on this intent. Returning it is not an
      // auto-resume and cannot fabricate an execution or verification result.
      return Object.freeze({ ok: true, code: 'resume_intent', record, resumeIntent: Object.freeze({ runtime: record.runtime, laneRef: record.laneRef, resumeKind: record.resumeKind, resumeRef: record.resumeRef }) })
    },
    cancel ({ id, roomCode: cancelRoom, authorityRef: cancelAuthority, reason = 'interrupt' } = {}) {
      const record = records.get(id)
      if (!record) return denied('unknown_continuation')
      if (cancelRoom !== roomCode || cancelAuthority !== authorityRef) return denied('continuation_authority_mismatch')
      if (record.state === 'canceled') return Object.freeze({ ok: true, code: 'idempotent_cancel', record })
      // Do not preserve an arbitrary reason string: it might be provider prose.
      // The canceled execution boundary is the safe observable fact.
      const canceled = clone({ ...record, state: 'canceled', resumeKind: null, resumeRef: null, executionBoundary: { ...record.executionBoundary, state: 'Canceled' }, verification: 'unverified' })
      records.set(id, canceled)
      return Object.freeze({ ok: true, code: 'canceled', record: canceled })
    },
  }
  dispatchers.add(dispatcher)
  return Object.freeze(dispatcher)
}

export const isBridgeContinuationDispatcher = (value) => dispatchers.has(value)
