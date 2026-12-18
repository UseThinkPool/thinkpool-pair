// A safe recovery envelope. It records a bounded decision; it never performs a
// retry and therefore cannot alter native adapter transport behavior.

import { isSecretFreeRoomPayload, runtimeSupportsCapability } from './runtime-contract.mjs'

export const ERROR_RECOVERY_VERSION = 1
export const MAX_RECOVERY_ATTEMPTS = 3
const CODE = /^[a-z][a-z0-9_-]{0,79}$/
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,159}$/

const policyFor = ({ runtime, capabilityId }) => runtimeSupportsCapability(runtime, capabilityId)
  ? Object.freeze({ maxAttempts: MAX_RECOVERY_ATTEMPTS })
  : Object.freeze({ maxAttempts: 1 })

export function normalizeErrorRecovery({ runtime, capabilityId, code = 'runtime_error', retryable = false, attempt = 1, evidenceRefs = [] } = {}) {
  const policy = policyFor({ runtime, capabilityId })
  const safeAttempt = Math.max(1, Math.min(policy.maxAttempts, Number.isSafeInteger(attempt) ? attempt : 1))
  const safeRefs = (Array.isArray(evidenceRefs) ? evidenceRefs : []).slice(0, 16)
    .filter((ref) => ref && SAFE_REF.test(String(ref.type || '')) && SAFE_REF.test(String(ref.id || '')))
    .map((ref) => ({ type: String(ref.type), id: String(ref.id) }))
  const admitted = runtimeSupportsCapability(runtime, capabilityId) && CODE.test(String(code))
  const canRetry = admitted && retryable === true && safeAttempt < policy.maxAttempts
  const envelope = {
    version: ERROR_RECOVERY_VERSION,
    capabilityId: admitted ? capabilityId : 'unknown',
    code: admitted ? String(code) : 'invalid_recovery_input',
    retryable: canRetry,
    attempt: safeAttempt,
    maxAttempts: policy.maxAttempts,
    next: canRetry ? 'retry' : (admitted && retryable === true ? 'ask_human' : 'stop'),
    evidenceRefs: safeRefs,
  }
  return Object.freeze(isSecretFreeRoomPayload(envelope, 4096) ? envelope : {
    version: ERROR_RECOVERY_VERSION, capabilityId: 'unknown', code: 'invalid_recovery_input', retryable: false,
    attempt: 1, maxAttempts: 1, next: 'stop', evidenceRefs: [],
  })
}

export function recoveryCodeEvent(input) {
  const recovery = normalizeErrorRecovery(input)
  return Object.freeze({
    kind: recovery.next === 'ask_human' ? 'needs-input' : 'error',
    subtype: 'bounded_recovery',
    message: recovery.next === 'ask_human'
      ? `Recovery attempt ${recovery.attempt}/${recovery.maxAttempts} is exhausted; human input is required.`
      : `Recovery stopped safely (${recovery.code}).`,
    recovery,
    verified: false,
  })
}
