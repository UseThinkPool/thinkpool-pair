import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateRuntimeSwitch, runtimeSwitchTarget, RUNTIME_SWITCH_RUNTIMES } from './switch-runtime.mjs'

// Pure validation for the runtime-switch wire request (room channel). Mirrors
// switch-provider.test.mjs: locks the decidable branches so a refactor can't
// silently flip a reject into an accept. Wire contract LOCKED on publish
// (docs/specs/2026-08-24-runtime-switch-inplace.md).

const REG = ['zai-glm-53', 'zai-glm-52', 'openrouter-x']

test('R1 — missing/unknown runtime → ok:false "unknown runtime"', () => {
  for (const bad of [undefined, null, '', '   ', 'gpt', 'opencode', 'terminal', 'CLAUDE']) {
    const r = validateRuntimeSwitch({ runtime: bad, currentRuntime: 'codex', registeredIds: REG })
    assert.equal(r.ok, false, `rejects ${JSON.stringify(bad)}`)
    assert.equal(r.error, 'unknown runtime')
  }
})

test('R1b — opencode is not a v1 target', () => {
  assert.equal(RUNTIME_SWITCH_RUNTIMES.includes('opencode'), false)
})

test('R2 — claude target + unknown provider → ok:false "unknown provider"', () => {
  for (const bad of ['openai', 'glm-99', 'made-up']) {
    const r = validateRuntimeSwitch({ runtime: 'claude', provider: bad, currentRuntime: 'codex', registeredIds: REG })
    assert.equal(r.ok, false, `rejects ${bad}`)
    assert.equal(r.error, 'unknown provider')
  }
})

test('R2b — claude target accepts builtin + registered providers and bare anthropic', () => {
  for (const good of [undefined, null, '', 'anthropic', 'zai-glm-53']) {
    const r = validateRuntimeSwitch({ runtime: 'claude', provider: good, currentRuntime: 'codex', registeredIds: REG })
    assert.equal(r.ok, true, `accepts ${JSON.stringify(good)}`)
    assert.equal(r.noop, false)
  }
})

test('R2c — claude + unknown provider rejects even without registeredIds (defensive, never throws)', () => {
  const r = validateRuntimeSwitch({ runtime: 'claude', provider: 'zai-glm-53', currentRuntime: 'codex' })
  assert.equal(r.ok, false)
  assert.equal(r.error, 'unknown provider')
})

test('R3 — codex/hermes/antigravity target + provider → ok:false "provider not applicable"', () => {
  for (const rt of ['codex', 'hermes', 'antigravity']) {
    for (const bad of ['anthropic', 'zai-glm-53']) {
      const r = validateRuntimeSwitch({ runtime: rt, provider: bad, currentRuntime: 'claude', registeredIds: REG })
      assert.equal(r.ok, false, `rejects ${rt}+${bad}`)
      assert.equal(r.error, 'provider not applicable')
    }
  }
})

test('R3b — codex/hermes/antigravity accept an omitted provider', () => {
  for (const rt of ['codex', 'hermes', 'antigravity']) {
    for (const ok of [undefined, null, '']) {
      const r = validateRuntimeSwitch({ runtime: rt, provider: ok, currentRuntime: 'claude', registeredIds: REG })
      assert.equal(r.ok, true, `accepts ${rt} with ${JSON.stringify(ok)}`)
      assert.equal(r.noop, false)
    }
  }
})

test('R4 — same runtime same provider → noop:true', () => {
  // claude → claude, builtin
  assert.deepEqual(
    validateRuntimeSwitch({ runtime: 'claude', provider: undefined, currentRuntime: 'claude', currentProvider: null, registeredIds: REG }),
    { ok: true, noop: true })
  // claude → claude, same custom
  assert.deepEqual(
    validateRuntimeSwitch({ runtime: 'claude', provider: 'zai-glm-53', currentRuntime: 'claude', currentProvider: 'zai-glm-53', registeredIds: REG }),
    { ok: true, noop: true })
  // null ↔ 'anthropic' is the SAME provider (effectiveProvider)
  assert.deepEqual(
    validateRuntimeSwitch({ runtime: 'claude', provider: 'anthropic', currentRuntime: 'claude', currentProvider: null, registeredIds: REG }),
    { ok: true, noop: true })
  // codex → codex / hermes → hermes (no provider dimension)
  assert.deepEqual(
    validateRuntimeSwitch({ runtime: 'codex', currentRuntime: 'codex', registeredIds: REG }),
    { ok: true, noop: true })
  assert.deepEqual(
    validateRuntimeSwitch({ runtime: 'hermes', currentRuntime: 'hermes', registeredIds: REG }),
    { ok: true, noop: true })
})

test('R5 — same runtime different provider → ok:false, cross-runtime wire is not a provider switch', () => {
  const r = validateRuntimeSwitch({ runtime: 'claude', provider: 'zai-glm-53', currentRuntime: 'claude', currentProvider: 'anthropic', registeredIds: REG })
  assert.equal(r.ok, false)
  assert.equal(r.error, 'same runtime — use provider switch')
})

test('R6 — valid cross-runtime switches', () => {
  assert.deepEqual(
    validateRuntimeSwitch({ runtime: 'claude', provider: 'zai-glm-53', currentRuntime: 'codex', registeredIds: REG }),
    { ok: true, noop: false })
  assert.deepEqual(
    validateRuntimeSwitch({ runtime: 'codex', currentRuntime: 'claude', currentProvider: 'zai-glm-53', registeredIds: REG }),
    { ok: true, noop: false })
  assert.deepEqual(
    validateRuntimeSwitch({ runtime: 'hermes', model: 'nous:z-ai/glm-5.2', currentRuntime: 'codex', registeredIds: REG }),
    { ok: true, noop: false })
  // missing currentRuntime defaults to claude (legacy entries) — codex/hermes still real switches
  assert.deepEqual(
    validateRuntimeSwitch({ runtime: 'hermes', currentRuntime: undefined, registeredIds: REG }),
    { ok: true, noop: false })
})

test('R6b — antigravity switches in from and out to every other runtime', () => {
  for (const other of ['claude', 'codex', 'hermes']) {
    assert.deepEqual(validateRuntimeSwitch({ runtime: 'antigravity', currentRuntime: other, registeredIds: REG }), { ok: true, noop: false })
    assert.deepEqual(validateRuntimeSwitch({ runtime: other, currentRuntime: 'antigravity', registeredIds: REG }), { ok: true, noop: false })
  }
  assert.deepEqual(validateRuntimeSwitch({ runtime: 'antigravity', currentRuntime: 'antigravity', registeredIds: REG }), { ok: true, noop: true })
})

test('runtimeSwitchTarget — only hermes carries a model id; claude keeps a custom provider id', () => {
  assert.deepEqual(
    runtimeSwitchTarget({ runtime: 'hermes', model: 'nous:z-ai/glm-5.2' }),
    { runtime: 'hermes', provider: null, model: 'nous:z-ai/glm-5.2' })
  assert.deepEqual(
    runtimeSwitchTarget({ runtime: 'codex', model: 'gpt-5.6-terra' }),
    { runtime: 'codex', provider: null, model: null }, 'codex seeds its own catalog, never an inherited id')
  assert.deepEqual(
    runtimeSwitchTarget({ runtime: 'antigravity', model: 'claude-opus-4-8' }),
    { runtime: 'antigravity', provider: null, model: null }, 'antigravity starts on its own default, never an inherited id')
  assert.deepEqual(
    runtimeSwitchTarget({ runtime: 'claude', provider: 'zai-glm-53', model: 'claude-opus-4-8' }),
    { runtime: 'claude', provider: 'zai-glm-53', model: null }, 'claude model comes from the provider config')
  assert.deepEqual(
    runtimeSwitchTarget({ runtime: 'claude', provider: 'anthropic' }),
    { runtime: 'claude', provider: null, model: null })
})
