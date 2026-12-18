/*
 * Provider resilience policy primitives.
 *
 * This module never makes a network call or reads provider credentials. Phase 1
 * adds an injected same-target controller, but transport remains owned by the
 * Claude session and fallback remains unavailable.
 */
import { isSecretFreeRoomPayload } from './runtime-contract.mjs'

export const RESILIENCE_VERSION = 1
export const MAX_NETWORK_ATTEMPTS = 3
export const MAX_SAME_TARGET_ATTEMPTS = 2
export const TRANSIENT_FAILURES = new Set(['timeout', 'network', 'rate_limit', 'overload', 'upstream_5xx'])
const RETRYABLE = [...TRANSIENT_FAILURES]
const TRACE_FIELDS = new Set(['traceId', 'turnRev', 'attempt', 'targetProviderId', 'targetProviderName', 'requestedModel', 'actualConfiguredModel', 'phase', 'outcome', 'failureClass', 'elapsedMs', 'retryAfterMs', 'fallbackFrom'])
const OUTCOMES = new Set(['started', 'retrying', 'failed', 'fallback', 'succeeded', 'circuit_open', 'cap_blocked'])
const TRACE_TEXT_FIELDS = new Set(['traceId', 'targetProviderId', 'targetProviderName', 'requestedModel', 'actualConfiguredModel', 'phase', 'failureClass', 'fallbackFrom'])
const TRACE_URL_OR_PATH = /(?:[a-z][a-z0-9+.-]*:\/\/|(?:^|[\s"'(])\/(?:Users|home|private|tmp)\/|[a-z]:\\|\\\\)/i

export const DEFAULT_RESILIENCE_POLICY = Object.freeze({
  v: RESILIENCE_VERSION,
  enabled: false,
  timeoutMs: 90000,
  maxAttempts: 2,
  retryOn: RETRYABLE,
  circuit: Object.freeze({ failureThreshold: 3, windowMs: 60000, cooldownMs: 30000 }),
  fallback: Object.freeze([]),
})

const plainObject = (x) => !!x && typeof x === 'object' && !Array.isArray(x)
const positiveInt = (x) => Number.isInteger(x) && x > 0
const text = (x) => typeof x === 'string' && x.trim() ? x.trim() : null
const safeTraceText = (value) => {
  const normalized = text(value)
  if (!normalized || normalized.length > 160 || TRACE_URL_OR_PATH.test(normalized)) return null
  return isSecretFreeRoomPayload({ value: normalized }, 512) ? normalized : null
}

/**
 * Validate and canonicalize the non-secret provider policy. Missing policy is
 * the explicit observe-only default. Extra fields are discarded rather than
 * copied into a room-facing projection.
 */
export function validateResiliencePolicy(input, { providers = [], primaryProviderId = null } = {}) {
  if (input == null) return { ok: true, value: { ...DEFAULT_RESILIENCE_POLICY, retryOn: [...RETRYABLE], circuit: { ...DEFAULT_RESILIENCE_POLICY.circuit }, fallback: [] } }
  if (!plainObject(input) || input.v !== RESILIENCE_VERSION) return { ok: false, error: 'unsupported resilience policy version' }
  if (typeof input.enabled !== 'boolean') return { ok: false, error: 'enabled must be boolean' }
  if (!Number.isInteger(input.timeoutMs) || input.timeoutMs < 30000 || input.timeoutMs > 120000) return { ok: false, error: 'timeoutMs must be 30000..120000' }
  if (!positiveInt(input.maxAttempts)) return { ok: false, error: 'maxAttempts must be a positive integer' }
  if (!Array.isArray(input.retryOn) || input.retryOn.some((x) => !TRANSIENT_FAILURES.has(x))) return { ok: false, error: 'retryOn contains an unsupported failure class' }
  if (!plainObject(input.circuit) || !positiveInt(input.circuit.failureThreshold) || !positiveInt(input.circuit.windowMs) || !positiveInt(input.circuit.cooldownMs)) return { ok: false, error: 'invalid circuit policy' }
  if (!Array.isArray(input.fallback)) return { ok: false, error: 'fallback must be an array' }
  const fallback = []
  for (const candidate of input.fallback) {
    if (!plainObject(candidate) || !text(candidate.providerId) || !text(candidate.model) || candidate.allow !== true) return { ok: false, error: 'invalid fallback target' }
    // Phase 0 stores only the conservative v1 declarations. A future UI may add
    // explicit elevated consent, but it must not be smuggled in via this shape.
    if (candidate.privacyClass !== 'same' || !['same', 'same-or-lower'].includes(candidate.costClass)) return { ok: false, error: 'fallback privacy/cost class is not eligible' }
    if (primaryProviderId && candidate.providerId === primaryProviderId) return { ok: false, error: 'fallback cannot target itself' }
    if (providers.length) {
      const row = providers.find((provider) => provider?.id === candidate.providerId)
      if (!row || row.id === 'anthropic' || row.model !== candidate.model) return { ok: false, error: 'fallback must name a registered exact provider/model target' }
    }
    fallback.push({ providerId: text(candidate.providerId), model: text(candidate.model), allow: true, privacyClass: candidate.privacyClass, costClass: candidate.costClass })
  }
  return {
    ok: true,
    value: {
      v: RESILIENCE_VERSION,
      enabled: input.enabled,
      timeoutMs: input.timeoutMs,
      // A malformed high value may never increase live network work.
      maxAttempts: Math.min(input.maxAttempts, MAX_NETWORK_ATTEMPTS),
      retryOn: [...new Set(input.retryOn)],
      circuit: { failureThreshold: input.circuit.failureThreshold, windowMs: input.circuit.windowMs, cooldownMs: input.circuit.cooldownMs },
      fallback,
    },
  }
}

/** Safe allowlist projection for local diagnostics / room-safe metadata. */
export function resilienceProjection(input) {
  const validated = validateResiliencePolicy(input)
  if (!validated.ok) return null
  const p = validated.value
  return { v: p.v, enabled: p.enabled, timeoutMs: p.timeoutMs, maxAttempts: p.maxAttempts, retryOn: [...p.retryOn], circuit: { ...p.circuit }, fallback: p.fallback.map((x) => ({ ...x })) }
}

/** Coarse classification only. It intentionally does not return raw errors. */
export function classifyProviderFailure(input = {}) {
  const status = Number(input.status || input.statusCode || 0)
  const code = String(input.code || '').toLowerCase()
  const message = String(input.message || input.error?.message || '').toLowerCase()
  if (input.aborted || /\babort(ed|error)?\b|cancelled|canceled/.test(`${code} ${message}`)) return 'user_abort'
  if (input.permissionDenied || /permission denied|forbidden by policy|guardrail/.test(`${code} ${message}`)) return 'permission_denied'
  if (status === 401 || status === 403 || /unauthori[sz]ed|invalid (api )?key|credential/.test(`${code} ${message}`)) return 'auth'
  if (status === 429 || /rate.?limit/.test(`${code} ${message}`)) return 'rate_limit'
  if (status === 529 || /overload|overloaded/.test(`${code} ${message}`)) return 'overload'
  if (status >= 500 && status <= 599) return 'upstream_5xx'
  if (/timeout|timed out|deadline exceeded|etimedout/.test(`${code} ${message}`)) return 'timeout'
  if (/econnreset|enotfound|eai_again|socket|connection (closed|reset)|fetch failed|network error/.test(`${code} ${message}`)) return 'network'
  if (status === 400 || /invalid model|unknown model/.test(`${code} ${message}`)) return 'invalid_model'
  if (/context length|request too large|payload too large|too many tokens/.test(`${code} ${message}`)) return 'request_too_large'
  if (status >= 400 && status < 500) return 'invalid_request'
  return 'unknown'
}

export const isReplaySafe = ({ outputVisible = false, toolOutputVisible = false, aborted = false, permissionDenied = false, nonIdempotent = false } = {}) => !(outputVisible || toolOutputVisible || aborted || permissionDenied || nonIdempotent)

/** Resolve only registered custom Claude targets with their exact configured model. */
export function resolveAttemptTarget({ runtime = 'claude', providers = [], providerId, model } = {}) {
  if (runtime !== 'claude' || !text(providerId) || !text(model)) return null
  const provider = providers.find((p) => p && p.id === providerId && p.id !== 'anthropic' && p.model === model)
  if (!provider) return null
  return { providerId: provider.id, targetProviderName: text(provider.name) || provider.id, actualConfiguredModel: provider.model }
}

/** All eight Phase-2 eligibility gates in a pure, fail-closed form. */
export function assessFallbackEligibility({ runtime = 'claude', providers = [], primary, candidate, policy, outputVisible = false, toolOutputVisible = false, aborted = false, permissionDenied = false, capAllowed = true, circuit = 'closed' } = {}) {
  if (!isReplaySafe({ outputVisible, toolOutputVisible, aborted, permissionDenied })) return { ok: false, reason: 'replay_unsafe' }
  if (circuit !== 'closed') return { ok: false, reason: 'circuit_open' }
  if (!capAllowed) return { ok: false, reason: 'cap_blocked' }
  const checked = validateResiliencePolicy(policy)
  if (!checked.ok || !checked.value.enabled || runtime !== 'claude') return { ok: false, reason: 'policy_disabled' }
  const target = resolveAttemptTarget({ runtime, providers, providerId: candidate?.providerId, model: candidate?.model })
  if (!target) return { ok: false, reason: 'unknown_target' }
  const configured = checked.value.fallback.find((x) => x.providerId === target.providerId && x.model === target.actualConfiguredModel)
  if (!configured?.allow) return { ok: false, reason: 'not_explicitly_allowed' }
  if (configured.privacyClass !== 'same' || !['same', 'same-or-lower'].includes(configured.costClass)) return { ok: false, reason: 'boundary_not_consented' }
  if (primary?.providerId === target.providerId && primary?.actualConfiguredModel === target.actualConfiguredModel) return { ok: false, reason: 'same_target' }
  return { ok: true, target, fallback: configured }
}

/** Local-only total-attempt accounting. It is intentionally not a retry engine. */
export function createAttemptLedger({ maxAttempts = MAX_NETWORK_ATTEMPTS, traceId = 'local', turnRev = null, onRecord = null } = {}) {
  const ceiling = Math.max(1, Math.min(Number.isInteger(maxAttempts) ? maxAttempts : 1, MAX_NETWORK_ATTEMPTS))
  const records = []
  const record = (entry = {}) => {
    if (records.length >= ceiling) return null
    const next = safeTraceRecord({ traceId, turnRev, attempt: Math.min(records.length + 1, ceiling), ...entry })
    records.push(next)
    try { onRecord?.(next) } catch { /* observation must never affect the session */ }
    return next
  }
  return {
    get ceiling() { return ceiling },
    get attempts() { return records.length },
    get records() { return records.map((x) => ({ ...x })) },
    canSubmit() { return records.length < ceiling },
    record,
  }
}

/** Memory-only circuit breaker keyed by bridge/provider/exact-model. */
export function createMemoryCircuit({ now = () => Date.now() } = {}) {
  const states = new Map()
  const keyOf = ({ bridgeHostId, providerId, model } = {}) => `${bridgeHostId || ''}\u0000${providerId || ''}\u0000${model || ''}`
  const stateFor = (target) => states.get(keyOf(target)) || { failures: [], openUntil: 0, probing: false }
  const put = (target, state) => states.set(keyOf(target), state)
  return {
    preflight(target) {
      const state = stateFor(target); const t = now()
      if (state.openUntil > t) return { ok: false, state: 'open' }
      if (state.openUntil && state.openUntil <= t) {
        if (state.probing) return { ok: false, state: 'half_open_busy' }
        state.probing = true; put(target, state); return { ok: true, state: 'half_open' }
      }
      return { ok: true, state: 'closed' }
    },
    success(target) { states.delete(keyOf(target)) },
    failure(target, policy, failureClass) {
      if (!TRANSIENT_FAILURES.has(failureClass)) return { state: this.preflight(target).state, counted: false }
      const state = stateFor(target); const t = now(); const circuit = policy?.circuit || DEFAULT_RESILIENCE_POLICY.circuit
      if (state.probing) { state.probing = false; state.failures = []; state.openUntil = t + circuit.cooldownMs; put(target, state); return { state: 'open', counted: true } }
      state.failures = state.failures.filter((at) => at > t - circuit.windowMs)
      state.failures.push(t)
      if (state.failures.length >= circuit.failureThreshold) state.openUntil = t + circuit.cooldownMs
      put(target, state)
      return { state: state.openUntil > t ? 'open' : 'closed', counted: true }
    },
    // Test/diagnostic-only metadata. Never returns credentials, URLs, or prompts.
    snapshot(target) { const s = stateFor(target); return { failures: s.failures.length, openUntil: s.openUntil, probing: s.probing } },
  }
}

/**
 * Apply the only authoritative provider-work cap currently available at the
 * bridge boundary. Ordinary/uncapped lanes remain admissible, but the result
 * names that absence explicitly so the host can record `cap_not_configured`
 * rather than pretending an approval occurred.
 */
export function providerResilienceCapAdmission(budget) {
  if (!budget || budget.capTokens == null) {
    return { allowed: true, configured: false, reason: 'cap_not_configured' }
  }
  const capTokens = Number(budget.capTokens)
  const spentTokens = Number(budget.spentTokens)
  const allowed = Number.isFinite(capTokens)
    && capTokens >= 0
    && Number.isFinite(spentTokens)
    && spentTokens >= 0
    && budget.killed !== true
    && spentTokens < capTokens
  return { allowed, configured: true, reason: allowed ? 'within_cap' : 'cap_blocked' }
}

/**
 * Pure, injected Phase-1 controller for a single exact custom Claude target.
 *
 * The bridge/session integration owns transport and invokes this controller at
 * turn start, before each submission, after visible output, and at terminal
 * success/failure. It intentionally has no fallback path and cannot resolve a
 * built-in Anthropic target. A caller must inject both the authoritative cap
 * admission gate and the bridge-scoped memory circuit; missing or broken gates
 * deny the submission rather than guessing that it is safe.
 */
export function createSameTargetResilienceController({
  runtime = 'claude', providers = [], providerId, model, requestedModel = model,
  policy, bridgeHostId = null, circuit, capGate, traceId = 'local', turnRev = null,
  onRecord = null,
} = {}) {
  let checked
  try { checked = validateResiliencePolicy(policy, { providers, primaryProviderId: providerId }) } catch { checked = { ok: false } }
  let target = null
  try { target = resolveAttemptTarget({ runtime, providers, providerId, model }) } catch { /* malformed registry is not retryable */ }
  const configured = checked?.ok && checked.value.enabled && target && runtime === 'claude'
  const circuitReady = !!circuit && typeof circuit.preflight === 'function' && typeof circuit.failure === 'function' && typeof circuit.success === 'function'
  const ceiling = configured ? Math.min(checked.value.maxAttempts, MAX_SAME_TARGET_ATTEMPTS) : 0
  const targetKey = target && { bridgeHostId, providerId: target.providerId, model: target.actualConfiguredModel }
  const base = target && {
    traceId,
    turnRev,
    targetProviderId: target.providerId,
    targetProviderName: target.targetProviderName,
    requestedModel,
    actualConfiguredModel: target.actualConfiguredModel,
    phase: 'same_target',
  }
  let started = false
  let submissions = 0
  let awaitingOutcome = false
  let retryEligible = false
  let outputVisible = false
  let toolOutputVisible = false
  let aborted = false
  let permissionDenied = false
  let finished = false

  const makeRecord = (outcome, extra = {}, attempt = submissions) => safeTraceRecord({
    ...base,
    attempt: Math.max(1, attempt),
    outcome,
    ...extra,
  })
  const emit = (outcome, extra) => {
    const record = makeRecord(outcome, extra)
    try { onRecord?.(record) } catch { /* trace observers are never control flow */ }
    return record
  }
  const blocked = (outcome = 'failed', extra) => ({ admitted: false, record: emit(outcome, extra) })
  const replaySafe = () => isReplaySafe({ outputVisible, toolOutputVisible, aborted, permissionDenied })

  return {
    /** Mark the controller as belonging to this turn; no provider work occurs here. */
    start() { started = true },

    /** Once any assistant/tool output is visible, automatic replay is permanently disabled. */
    visibleOutput({ tool = false } = {}) {
      outputVisible = true
      if (tool) toolOutputVisible = true
      retryEligible = false
    },

    /**
     * Admit exactly one upcoming submission. The cap gate is awaited before
     * transport, and any false/unknown/throwing result denies the attempt.
     */
    async preflight() {
      if (!started) started = true
      if (!configured || !circuitReady || finished || awaitingOutcome || submissions >= ceiling) return blocked()
      if (submissions > 0 && (!retryEligible || !replaySafe())) return blocked()
      const pending = makeRecord(submissions === 0 ? 'started' : 'retrying', {}, submissions + 1)
      let admitted = false
      try {
        const result = await capGate?.(pending)
        admitted = result === true || result?.allowed === true
      } catch { admitted = false }
      if (!admitted) return blocked('cap_blocked')
      let circuitState
      try { circuitState = circuit.preflight(targetKey) } catch { return blocked() }
      if (!circuitState?.ok) return blocked('circuit_open')
      submissions += 1
      awaitingOutcome = true
      retryEligible = false
      return { admitted: true, record: emit(submissions === 1 ? 'started' : 'retrying') }
    },

    /** Classify a raw transport failure locally and expose only a coarse trace. */
    failure(input = {}) {
      if (!awaitingOutcome || finished) return null
      awaitingOutcome = false
      const failureClass = classifyProviderFailure(input)
      if (failureClass === 'user_abort') aborted = true
      if (failureClass === 'permission_denied') permissionDenied = true
      let circuitUsable = true
      if (TRANSIENT_FAILURES.has(failureClass)) {
        try {
          const state = circuit.failure(targetKey, checked.value, failureClass)
          if (state?.state === 'open') circuitUsable = false
        } catch { circuitUsable = false }
      }
      retryEligible = circuitUsable && checked.value.retryOn.includes(failureClass) && replaySafe() && submissions < ceiling
      return emit('failed', { failureClass })
    },

    /** Close/reset the injected circuit after a completed provider response. */
    success() {
      if (!awaitingOutcome || finished) return null
      awaitingOutcome = false
      finished = true
      try { circuit.success(targetKey) } catch { /* a completed response is never replayed */ }
      return emit('succeeded')
    },
  }
}

export function safeTraceRecord(input = {}) {
  const out = {}
  for (const key of TRACE_FIELDS) {
    if (input[key] === undefined || input[key] === null) continue
    if (TRACE_TEXT_FIELDS.has(key)) {
      const value = safeTraceText(input[key])
      if (value) out[key] = value
    } else if (key === 'turnRev') {
      if (Number.isSafeInteger(input[key]) && input[key] >= 0) out[key] = input[key]
    } else out[key] = input[key]
  }
  out.attempt = Math.max(1, Math.min(Number(out.attempt) || 1, MAX_NETWORK_ATTEMPTS))
  if (!OUTCOMES.has(out.outcome)) out.outcome = 'failed'
  if (out.failureClass && !/^[a-z0-9_]+$/.test(String(out.failureClass))) delete out.failureClass
  for (const key of ['elapsedMs', 'retryAfterMs']) if (out[key] != null) out[key] = Math.max(0, Math.floor(Number(out[key]) || 0))
  return out
}

/** A room-safe line assembled exclusively from the allowlisted coarse record. */
export function formatResilienceTrace(input) {
  const r = safeTraceRecord(input)
  const target = [r.targetProviderName || r.targetProviderId, r.actualConfiguredModel].filter(Boolean).join(' / ') || 'configured provider'
  const failure = r.failureClass ? ` (${r.failureClass.replaceAll('_', ' ')})` : ''
  if (r.outcome === 'retrying') return `${target} unavailable${failure} — retrying once before output (attempt ${r.attempt} of ${MAX_SAME_TARGET_ATTEMPTS}).`
  if (r.outcome === 'circuit_open') return `${target} is temporarily unavailable; its local circuit is open.`
  if (r.outcome === 'cap_blocked') return `Additional provider work was blocked by the applicable cap.`
  if (r.outcome === 'succeeded') return `${target} completed.`
  if (r.outcome === 'fallback') return `Configured fallback selected: ${target}.`
  return `${target} failed${failure}.`
}
