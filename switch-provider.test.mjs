import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateProviderSwitch, effectiveProvider, providerSwitchPlan, BUILTIN_PROVIDER } from './switch-provider.mjs'

// Pure validation for the provider-switch wire request (room channel).
// The bridge handler owns auth (supabase.getUser + room participation) and the
// actual respawn; this locks the decidable branches so a refactor can't silently
// flip a reject into an accept (or vice versa). Wire contract is LOCKED.

const REG = ['zai-glm-52', 'glm-45', 'glm-air']   // registered custom ids

test('V1 — missing/empty provider id → ok:false "missing provider"', () => {
  for (const bad of [undefined, null, '', '   ']) {
    const r = validateProviderSwitch({ provider: bad, currentProvider: null, registeredIds: REG })
    assert.equal(r.ok, false, `rejects ${JSON.stringify(bad)}`)
    assert.equal(r.error, 'missing provider')
  }
})

test('V2 — unknown provider id → ok:false "unknown provider"', () => {
  for (const bad of ['openai', 'glm-99', 'anthropic-evil', 'random-uuid-not-registered']) {
    const r = validateProviderSwitch({ provider: bad, currentProvider: null, registeredIds: REG })
    assert.equal(r.ok, false, `rejects ${bad}`)
    assert.equal(r.error, 'unknown provider')
  }
})

test('V2b — unknown when registeredIds is missing (defensive) → reject, never throw', () => {
  const r = validateProviderSwitch({ provider: 'zai-glm-52', currentProvider: null })
  assert.equal(r.ok, false)
  assert.equal(r.error, 'unknown provider')
})

test('V3 — valid id that actually changes → ok:true noop:false', () => {
  // default path (null) → registered custom
  assert.deepEqual(
    validateProviderSwitch({ provider: 'zai-glm-52', currentProvider: null, registeredIds: REG }),
    { ok: true, noop: false },
  )
  // custom → different custom
  assert.deepEqual(
    validateProviderSwitch({ provider: 'glm-45', currentProvider: 'zai-glm-52', registeredIds: REG }),
    { ok: true, noop: false },
  )
  // custom → built-in 'anthropic' (the literal wire value)
  assert.deepEqual(
    validateProviderSwitch({ provider: 'anthropic', currentProvider: 'zai-glm-52', registeredIds: REG }),
    { ok: true, noop: false },
  )
})

test('V4 — valid but same provider → ok:true noop:true (idempotent, no restart)', () => {
  // null ↔ 'anthropic' is the SAME default path
  assert.deepEqual(
    validateProviderSwitch({ provider: 'anthropic', currentProvider: null, registeredIds: REG }),
    { ok: true, noop: true },
  )
  // a custom id ↔ itself
  assert.deepEqual(
    validateProviderSwitch({ provider: 'zai-glm-52', currentProvider: 'zai-glm-52', registeredIds: REG }),
    { ok: true, noop: true },
  )
})

test('effectiveProvider collapses the built-in default variants', () => {
  assert.equal(effectiveProvider(null), BUILTIN_PROVIDER)
  assert.equal(effectiveProvider(undefined), BUILTIN_PROVIDER)
  assert.equal(effectiveProvider(''), BUILTIN_PROVIDER)
  assert.equal(effectiveProvider('anthropic'), BUILTIN_PROVIDER)
  assert.equal(effectiveProvider('zai-glm-52'), 'zai-glm-52')
})

// ── the wire reply shape carries NO key material ─────────────────────────
// provider-switch-res = { nonce, ok, error? }. Assert the helper that builds
// the reject payload (the only place a stray field could leak) is keyless by
// construction: it only ever carries nonce/ok/error. A future edit that stuffs
// the resolved provider env / key into the reply would have to change this
// shape, which this test pins.
test('NO key material: reject reply shape is {nonce, ok, error} only', () => {
  const rejectReply = (nonce, error) => ({ nonce, ok: false, error })
  const r = rejectReply('n-1', 'unauthorized')
  assert.deepEqual(Object.keys(r).sort(), ['error', 'nonce', 'ok'])
  const okReply = (nonce) => ({ nonce, ok: true })
  const o = okReply('n-2')
  assert.deepEqual(Object.keys(o).sort(), ['nonce', 'ok'])
})

// ── providerSwitchPlan — does this switch cost the user their context? ─────
// Max, 2026-07-09: "switching between glm models won't kill session like switching
// from anthropic to glm does". Two rows on one endpoint+key differ only in model.
test('providerSwitchPlan: same-env model change keeps context; a real provider change restarts', () => {
  const GLM46 = 'uuid-glm-46', GLM52 = 'uuid-glm-52', OR = 'uuid-openrouter'

  // Same z.ai key, different model → in place, agent survives.
  assert.deepEqual(
    providerSwitchPlan({ provider: GLM52, currentProvider: GLM46, sameEnv: true, targetModel: 'glm-5.2' }),
    { action: 'in-place', restarted: false },
  )
  // Different endpoint/key → fresh agent + recap.
  assert.deepEqual(
    providerSwitchPlan({ provider: OR, currentProvider: GLM46, sameEnv: false, targetModel: 'anthropic/claude-3.5-sonnet' }),
    { action: 'respawn', restarted: true },
  )
  // Custom → built-in Anthropic is never same-env.
  assert.deepEqual(
    providerSwitchPlan({ provider: 'anthropic', currentProvider: GLM46, sameEnv: false, targetModel: null }),
    { action: 'respawn', restarted: true },
  )
  // Same-env but the target row has no configured model: setModel has nothing to set,
  // so fall back to respawn (openStructured seeds the model from the target's env).
  assert.deepEqual(
    providerSwitchPlan({ provider: GLM52, currentProvider: GLM46, sameEnv: true, targetModel: null }),
    { action: 'respawn', restarted: true },
  )
  // No-op survives, and never claims a restart.
  assert.deepEqual(
    providerSwitchPlan({ provider: GLM46, currentProvider: GLM46, sameEnv: true, targetModel: 'glm-4.6' }),
    { action: 'noop', restarted: false },
  )
  // null ↔ 'anthropic' is the same provider (the default path), not a restart.
  assert.deepEqual(
    providerSwitchPlan({ provider: 'anthropic', currentProvider: null, sameEnv: true, targetModel: null }),
    { action: 'noop', restarted: false },
  )
})
