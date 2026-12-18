import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import {
  MAX_NETWORK_ATTEMPTS, assessFallbackEligibility, classifyProviderFailure, createAttemptLedger,
  createMemoryCircuit, createSameTargetResilienceController, formatResilienceTrace, isReplaySafe, resilienceProjection,
  providerResilienceCapAdmission, resolveAttemptTarget, safeTraceRecord, validateResiliencePolicy,
} from './provider-resilience.mjs'

const policy = {
  v: 1, enabled: true, timeoutMs: 90000, maxAttempts: 99,
  retryOn: ['timeout', 'network'], circuit: { failureThreshold: 3, windowMs: 60000, cooldownMs: 30000 },
  fallback: [{ providerId: 'backup', model: 'model-b', allow: true, privacyClass: 'same', costClass: 'same-or-lower' }],
}
const providers = [
  { id: 'primary', name: 'Primary', model: 'model-a', key: 'SENTINEL_KEY', baseUrl: 'https://sentinel.invalid' },
  { id: 'backup', name: 'Backup', model: 'model-b', key: 'SENTINEL_KEY', baseUrl: 'https://sentinel.invalid' },
]

test('policy validator is versioned, conservative, and caps total attempts', () => {
  const parsed = validateResiliencePolicy(policy)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.value.maxAttempts, MAX_NETWORK_ATTEMPTS)
  assert.equal(validateResiliencePolicy({ ...policy, v: 2 }).ok, false)
  assert.equal(validateResiliencePolicy({ ...policy, timeoutMs: 1 }).ok, false)
  assert.equal(validateResiliencePolicy({ ...policy, retryOn: ['auth'] }).ok, false)
  assert.equal(validateResiliencePolicy({ ...policy, fallback: [{ ...policy.fallback[0], privacyClass: 'different' }] }).ok, false)
  assert.equal(validateResiliencePolicy(policy, { providers, primaryProviderId: 'primary' }).ok, true)
  assert.equal(validateResiliencePolicy(policy, { providers, primaryProviderId: 'backup' }).ok, false, 'self fallback is rejected')
  assert.equal(validateResiliencePolicy({ ...policy, fallback: [{ ...policy.fallback[0], providerId: 'gone' }] }, { providers, primaryProviderId: 'primary' }).ok, false, 'stale provider id is rejected when registry is supplied')
  assert.equal(validateResiliencePolicy().value.enabled, false, 'missing policy is observe-only')
})

test('projections and formatted traces cannot serialize provider secrets, URLs, prompts, or raw errors', () => {
  const projected = resilienceProjection({ ...policy, key: 'SENTINEL_KEY', baseUrl: 'https://sentinel.invalid', prompt: 'SENTINEL_PROMPT' })
  const record = safeTraceRecord({ traceId: 't', attempt: 9, targetProviderId: 'primary', actualConfiguredModel: 'model-a', outcome: 'failed', failureClass: 'network', rawError: 'SENTINEL_ERROR', key: 'SENTINEL_KEY', baseUrl: 'https://sentinel.invalid', prompt: 'SENTINEL_PROMPT', path: '/SENTINEL_PATH' })
  const poisoned = safeTraceRecord({
    traceId: 'sk-SENTINELALLOWEDFIELD',
    targetProviderName: 'https://sentinel.invalid/private',
    requestedModel: '/Users/SENTINEL_PATH/model',
    actualConfiguredModel: 'bearer SENTINEL_ALLOWED_FIELD',
    outcome: 'failed',
  })
  const serialized = JSON.stringify({ projected, record, poisoned, line: formatResilienceTrace(poisoned) })
  assert.ok(!/SENTINEL_(?:KEY|PROMPT|ERROR|PATH|ALLOWED_FIELD)|SENTINELALLOWEDFIELD|sentinel\.invalid/i.test(serialized))
  assert.equal(record.attempt, 3)
  assert.deepEqual(poisoned, { attempt: 1, outcome: 'failed' })
})

test('retry trace says exactly what happens without promising fallback or changing provider', () => {
  const line = formatResilienceTrace({
    targetProviderName: 'GLM-5.2',
    actualConfiguredModel: 'glm-5.2',
    attempt: 2,
    outcome: 'retrying',
    failureClass: 'rate_limit',
  })
  assert.equal(line, 'GLM-5.2 / glm-5.2 unavailable (rate limit) — retrying once before output (attempt 2 of 2).')
  assert.doesNotMatch(line, /fallback|switch|another provider/i)
})

test('failure classifier is coarse and non-replayable boundaries remain non-replayable', () => {
  assert.equal(classifyProviderFailure({ status: 429, message: 'raw secret response' }), 'rate_limit')
  assert.equal(classifyProviderFailure({ status: 529 }), 'overload')
  assert.equal(classifyProviderFailure({ message: 'socket hang up' }), 'network')
  assert.equal(classifyProviderFailure({ status: 401 }), 'auth')
  assert.equal(classifyProviderFailure({ message: 'context length exceeded' }), 'request_too_large')
  assert.equal(isReplaySafe(), true)
  for (const key of ['outputVisible', 'toolOutputVisible', 'aborted', 'permissionDenied', 'nonIdempotent']) assert.equal(isReplaySafe({ [key]: true }), false, key)
})

test('attempt targets and fallback eligibility fail closed at runtime/provider/model/cap/replay boundaries', () => {
  const primary = resolveAttemptTarget({ providers, providerId: 'primary', model: 'model-a' })
  assert.deepEqual(primary, { providerId: 'primary', targetProviderName: 'Primary', actualConfiguredModel: 'model-a' })
  assert.equal(resolveAttemptTarget({ providers, providerId: 'primary', model: 'other' }), null)
  assert.equal(resolveAttemptTarget({ runtime: 'codex', providers, providerId: 'primary', model: 'model-a' }), null)
  assert.equal(assessFallbackEligibility({ providers, primary, candidate: { providerId: 'backup', model: 'model-b' }, policy }).ok, true)
  for (const extra of [{ runtime: 'hermes' }, { capAllowed: false }, { outputVisible: true }, { circuit: 'open' }, { candidate: { providerId: 'backup', model: 'wrong' } }]) assert.equal(assessFallbackEligibility({ providers, primary, candidate: { providerId: 'backup', model: 'model-b' }, policy, ...extra }).ok, false)
})

test('ledger observes but never exceeds three attempts', () => {
  const seen = []; const ledger = createAttemptLedger({ maxAttempts: 999, onRecord: (x) => seen.push(x) })
  assert.equal(ledger.ceiling, 3)
  while (ledger.canSubmit()) ledger.record({ outcome: 'retrying', targetProviderId: 'p' })
  assert.equal(ledger.attempts, 3)
  assert.equal(seen.length, 3)
})

test('memory circuit is target-isolated, opens without calls, and permits one half-open probe', () => {
  let clock = 0; const circuit = createMemoryCircuit({ now: () => clock }); const p = validateResiliencePolicy(policy).value
  const a = { bridgeHostId: 'host', providerId: 'p', model: 'a' }; const b = { bridgeHostId: 'host', providerId: 'p', model: 'b' }
  for (let i = 0; i < 3; i++) circuit.failure(a, p, 'network')
  assert.deepEqual(circuit.preflight(a), { ok: false, state: 'open' })
  assert.deepEqual(circuit.preflight(b), { ok: true, state: 'closed' }, 'model B remains isolated')
  clock = 30001
  assert.deepEqual(circuit.preflight(a), { ok: true, state: 'half_open' })
  assert.deepEqual(circuit.preflight(a), { ok: false, state: 'half_open_busy' }, 'only one probe')
  circuit.success(a)
  assert.deepEqual(circuit.preflight(a), { ok: true, state: 'closed' })
})

test('provider resilience cap admission uses a configured Flow ledger and names uncapped lanes honestly', () => {
  assert.deepEqual(providerResilienceCapAdmission(null), {
    allowed: true,
    configured: false,
    reason: 'cap_not_configured',
  })
  assert.deepEqual(providerResilienceCapAdmission({ capTokens: null, spentTokens: 99, killed: false }), {
    allowed: true,
    configured: false,
    reason: 'cap_not_configured',
  })
  assert.deepEqual(providerResilienceCapAdmission({ capTokens: 100, spentTokens: 99, killed: false }), {
    allowed: true,
    configured: true,
    reason: 'within_cap',
  })
  for (const budget of [
    { capTokens: 100, spentTokens: 100, killed: false },
    { capTokens: 100, spentTokens: 99, killed: true },
    { capTokens: 'broken', spentTokens: 0, killed: false },
  ]) {
    assert.deepEqual(providerResilienceCapAdmission(budget), {
      allowed: false,
      configured: true,
      reason: 'cap_blocked',
    })
  }
})

test('bridge wiring keeps resilience dark, custom-Claude-only, exact-targeted, and on the shared cap gate', () => {
  const bridgeSource = fs.readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
  assert.match(bridgeSource, /runtime === 'claude'\s*\?\s*resolveProviderResiliencePolicy\(provider\)/)
  assert.match(bridgeSource, /resolvedProviderResilience\?\.policy\?\.enabled === true/)
  assert.match(bridgeSource, /providerId:\s*resolvedProviderResilience\.target\.providerId/)
  assert.match(bridgeSource, /model:\s*resolvedProviderResilience\.target\.actualConfiguredModel/)
  assert.match(bridgeSource, /providerResilienceCapAdmission\(budget\)/)
  assert.match(bridgeSource, /cap_not_configured/)
  assert.match(bridgeSource, /resilience:\s*providerResilience/)
  assert.doesNotMatch(bridgeSource, /resilience:\s*providerResilience\s*\|\|/)
})

const sameTargetPolicy = {
  ...policy,
  maxAttempts: 99,
  retryOn: ['timeout', 'network', 'rate_limit'],
  fallback: [],
}

const makeController = ({ capGate = async () => true, circuit = createMemoryCircuit(), policy: configuredPolicy = sameTargetPolicy, providerId = 'primary', model = 'model-a', onRecord } = {}) => createSameTargetResilienceController({
  providers,
  providerId,
  model,
  policy: configuredPolicy,
  bridgeHostId: 'bridge-a',
  traceId: 'safe-trace',
  turnRev: 7,
  capGate,
  circuit,
  onRecord,
})

test('same-target controller admits a first submission and at most one configured transient retry', async () => {
  const capCalls = []
  const controller = makeController({ capGate: async (record) => { capCalls.push(record); return { allowed: true } } })
  controller.start()
  const first = await controller.preflight()
  assert.equal(first.admitted, true)
  assert.deepEqual(first.record, safeTraceRecord({ ...first.record, attempt: 1, outcome: 'started' }))
  assert.equal(controller.failure({ status: 429, message: 'SENTINEL_RAW_ERROR' }).failureClass, 'rate_limit')
  const second = await controller.preflight()
  assert.equal(second.admitted, true)
  assert.equal(second.record.attempt, 2)
  assert.equal(second.record.outcome, 'retrying')
  controller.failure({ code: 'ECONNRESET' })
  const exhausted = await controller.preflight()
  assert.equal(exhausted.admitted, false)
  assert.equal(capCalls.length, 2, 'the transport could receive at most two submissions')
  assert.deepEqual(capCalls.map((record) => record.attempt), [1, 2], 'cap admission receives the exact upcoming attempt')
})

test('same-target controller retries only configured timeout, network, and rate-limit failures', async (t) => {
  const cases = [
    [{ message: 'timed out waiting for provider' }, 'timeout'],
    [{ code: 'ENOTFOUND' }, 'network'],
    [{ status: 429 }, 'rate_limit'],
  ]
  for (const [failure, expected] of cases) {
    await t.test(expected, async () => {
      const controller = makeController()
      assert.equal((await controller.preflight()).admitted, true)
      assert.equal(controller.failure(failure).failureClass, expected)
      assert.equal((await controller.preflight()).admitted, true)
    })
  }
})

test('same-target controller refuses unconfigured, aborted, and permission-denied replays', async (t) => {
  const cases = [
    [{ status: 529 }, 'overload'],
    [{ aborted: true }, 'user_abort'],
    [{ permissionDenied: true }, 'permission_denied'],
  ]
  for (const [failure, expected] of cases) {
    await t.test(expected, async () => {
      let capCalls = 0
      const controller = makeController({ capGate: async () => { capCalls += 1; return true } })
      assert.equal((await controller.preflight()).admitted, true)
      assert.equal(controller.failure(failure).failureClass, expected)
      assert.equal((await controller.preflight()).admitted, false)
      assert.equal(capCalls, 1)
    })
  }
})

test('same-target controller never retries after visible assistant or tool output', async (t) => {
  for (const visible of [{}, { tool: true }]) {
    await t.test(visible.tool ? 'tool output' : 'assistant output', async () => {
      let capCalls = 0
      const controller = makeController({ capGate: async () => { capCalls += 1; return true } })
      assert.equal((await controller.preflight()).admitted, true)
      controller.visibleOutput(visible)
      controller.failure({ code: 'ECONNRESET' })
      assert.equal((await controller.preflight()).admitted, false)
      assert.equal(capCalls, 1)
    })
  }
})

test('same-target controller fails closed for cap refusal, cap errors, open circuits, malformed policy, and built-ins', async (t) => {
  await t.test('cap refusal blocks the retry before transport', async () => {
    let capCalls = 0
    const controller = makeController({ capGate: async () => (++capCalls === 1) })
    assert.equal((await controller.preflight()).admitted, true)
    controller.failure({ status: 429 })
    const blocked = await controller.preflight()
    assert.equal(blocked.admitted, false)
    assert.equal(blocked.record.outcome, 'cap_blocked')
    assert.equal(capCalls, 2)
  })
  await t.test('cap throw blocks the initial submission', async () => {
    const controller = makeController({ capGate: async () => { throw new Error('SENTINEL_CAP_FAILURE') } })
    const blocked = await controller.preflight()
    assert.equal(blocked.admitted, false)
    assert.equal(blocked.record.outcome, 'cap_blocked')
    assert.ok(!JSON.stringify(blocked).includes('SENTINEL_CAP_FAILURE'))
  })
  await t.test('open circuit is isolated by exact model and makes no submission', async () => {
    const circuit = createMemoryCircuit()
    const configured = validateResiliencePolicy({ ...sameTargetPolicy, circuit: { failureThreshold: 1, windowMs: 60000, cooldownMs: 30000 } }).value
    circuit.failure({ bridgeHostId: 'bridge-a', providerId: 'primary', model: 'model-a' }, configured, 'network')
    const controller = makeController({ circuit, policy: configured })
    const blocked = await controller.preflight()
    assert.equal(blocked.admitted, false)
    assert.equal(blocked.record.outcome, 'circuit_open')
    const otherModel = makeController({ circuit, model: 'model-b', providerId: 'backup', policy: configured })
    assert.equal((await otherModel.preflight()).admitted, true)
  })
  await t.test('invalid policy and Anthropic target cannot be admitted', async () => {
    assert.equal((await makeController({ policy: { ...sameTargetPolicy, v: 9 } }).preflight()).admitted, false)
    assert.equal((await makeController({ providerId: 'anthropic', model: 'model-a' }).preflight()).admitted, false)
  })
})

test('same-target controller records and cap inputs remain safe-trace compatible', async () => {
  const records = []; const capInputs = []
  const controller = makeController({
    onRecord: (record) => records.push(record),
    capGate: async (record) => { capInputs.push(record); return true },
  })
  assert.equal((await controller.preflight()).admitted, true)
  controller.failure({ status: 429, message: 'SENTINEL_PROVIDER_SECRET https://sentinel.invalid/private /Users/SENTINEL_PATH' })
  assert.equal((await controller.preflight()).admitted, true)
  const serialized = JSON.stringify({ records, capInputs })
  assert.ok(!/SENTINEL_PROVIDER_SECRET|sentinel\.invalid|SENTINEL_PATH/.test(serialized))
  for (const record of [...records, ...capInputs]) assert.deepEqual(record, safeTraceRecord(record))
})

test('same-target controller closes its circuit on success without permitting another submission', async () => {
  const circuit = createMemoryCircuit()
  const controller = makeController({ circuit })
  assert.equal((await controller.preflight()).admitted, true)
  assert.equal(controller.success().outcome, 'succeeded')
  assert.equal((await controller.preflight()).admitted, false)
  assert.deepEqual(circuit.preflight({ bridgeHostId: 'bridge-a', providerId: 'primary', model: 'model-a' }), { ok: true, state: 'closed' })
})
