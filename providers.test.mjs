import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

// Redirect ~/.thinkpool-pair into a throwaway HOME BEFORE importing the module —
// providers.mjs computes its file paths from os.homedir() at module-eval time, and
// os.homedir() honours $HOME on POSIX. A dynamic import (after we set HOME) is what
// makes that redirect stick. Never touch the real registry / keypair
// (feedback_no_clobber_real_creds_in_tests).
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-prov-home-'))
process.env.HOME = TMP_HOME
process.env.USERPROFILE = TMP_HOME
const P = await import('./providers.mjs')

const DIR = path.join(TMP_HOME, '.thinkpool-pair')
const mode = (f) => (fs.statSync(f).mode & 0o777)

test('keypair: generated once, persisted 0600, SPKI base64', () => {
  const b64 = P.publicKeyB64()
  assert.ok(b64 && b64.length > 300, 'public key looks like SPKI base64')
  const keyFile = path.join(DIR, 'bridge-key.json')
  assert.ok(fs.existsSync(keyFile))
  assert.equal(mode(keyFile), 0o600, 'bridge-key.json is 0600')
  // Idempotent — a second call returns the SAME key (no rotation).
  assert.equal(P.publicKeyB64(), b64)
})

test('seal/unseal roundtrip — node both ends', () => {
  const payload = { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api', model: 'anthropic/claude-3.5-sonnet', key: 'FAKE-key-abcdef' }
  const sealed = P.seal(payload)
  assert.equal(typeof sealed, 'string')
  const out = P.unseal(sealed)
  assert.deepEqual(out, payload)
})

test('seal/unseal handles a REAL-SIZE key (raw RSA-2048 would overflow)', () => {
  // ~200-char key (like a long real provider key) — proves the hybrid envelope is
  // needed: raw RSA-OAEP-2048 caps plaintext at 190 bytes and would throw here.
  const bigKey = 'FAKE-longkey-' + 'A'.repeat(200)
  const payload = { name: 'Big', baseUrl: 'https://api.example.com', model: 'gpt-x', key: bigKey }
  const sealed = P.seal(payload)
  assert.deepEqual(P.unseal(sealed), payload)
})

test('unseal rejects a tampered / malformed envelope', () => {
  assert.throws(() => P.unseal('not-base64-json'))
  const sealed = P.seal({ name: 'x', baseUrl: 'https://x.io', key: 'k' })
  // Flip a byte in the base64 → GCM auth-tag / RSA check fails.
  const bad = sealed.slice(0, -4) + (sealed.slice(-4) === 'AAAA' ? 'BBBB' : 'AAAA')
  assert.throws(() => P.unseal(bad))
})

test('CRUD: add → list → remove; providers.json is 0600', () => {
  const r = P.addProvider({ name: 'Z.ai GLM', baseUrl: 'https://api.z.ai/api/anthropic', model: 'glm-4', key: 'FAKE-zaikey-1234' })
  assert.ok(r.ok && r.id, 'add returned an id')
  const regFile = path.join(DIR, 'providers.json')
  assert.equal(mode(regFile), 0o600, 'providers.json is 0600')

  const list = P.listProviders()
  // Built-in first, then the one we added.
  assert.equal(list[0].id, 'anthropic')
  assert.equal(list[0].keyHint, null, 'built-in has no keyHint')
  const added = list.find((p) => p.id === r.id)
  assert.equal(added.name, 'Z.ai GLM')
  assert.equal(added.keyHint, '1234', 'keyHint = last 4 chars only')
  assert.equal(added.model, 'glm-4')
  assert.ok(!('key' in added) && !('baseUrl' in added), 'list never exposes key or baseUrl')

  const del = P.removeProvider(r.id)
  assert.ok(del.ok)
  assert.equal(P.listProviders().find((p) => p.id === r.id), undefined)
})

test('built-in anthropic cannot be removed', () => {
  const del = P.removeProvider('anthropic')
  assert.equal(del.ok, false)
  assert.match(del.error, /cannot be removed/)
})

test('validation: baseUrl must be https, name+key nonempty', () => {
  assert.equal(P.addProvider({ name: 'x', baseUrl: 'http://insecure.io', key: 'k' }).ok, false)
  assert.equal(P.addProvider({ name: 'x', baseUrl: 'not a url', key: 'k' }).ok, false)
  assert.equal(P.addProvider({ name: '', baseUrl: 'https://x.io', key: 'k' }).ok, false)
  assert.equal(P.addProvider({ name: 'x', baseUrl: 'https://x.io', key: '' }).ok, false)
  assert.equal(P.addProvider({ name: 'ok', baseUrl: 'https://x.io', key: 'k' }).ok, true)
})

test('loopback exception: plain http + keyless allowed ONLY for localhost', () => {
  // http is loopback-only — a remote http endpoint would ship the key in the clear.
  assert.equal(P.addProvider({ name: 'x', baseUrl: 'http://api.evil.io', key: 'k' }).ok, false)
  assert.equal(P.addProvider({ name: 'x', baseUrl: 'http://192.168.1.20:1234', key: 'k' }).ok, false, 'LAN is not loopback')
  // keyless is loopback-only — remote https still requires a key.
  assert.equal(P.addProvider({ name: 'x', baseUrl: 'https://api.z.ai/api/anthropic' }).ok, false)
  // The three loopback spellings all pass, http and keyless alike.
  assert.equal(P.addProvider({ name: 'LM Studio', baseUrl: 'http://localhost:1234', model: 'qwen3-coder' }).ok, true)
  assert.equal(P.addProvider({ name: 'llama.cpp', baseUrl: 'http://127.0.0.1:8080', model: 'm' }).ok, true)
  assert.equal(P.addProvider({ name: 'v6', baseUrl: 'http://[::1]:8080', model: 'm' }).ok, true)
  // isLoopbackHost is exported for the panel-side mirror.
  assert.equal(P.isLoopbackHost('localhost'), true)
  assert.equal(P.isLoopbackHost('127.0.0.99'), true)
  assert.equal(P.isLoopbackHost('[::1]'), true)
  assert.equal(P.isLoopbackHost('evil.io'), false)
  assert.equal(P.isLoopbackHost('127.evil.io'), false, 'dotted-name spoof is not loopback')
})

test('resolveProviderEnv synthesizes a placeholder token for a keyless local provider', () => {
  const r = P.addProvider({ name: 'Local', baseUrl: 'http://127.0.0.1:1234', model: 'qwen3-coder' })
  assert.ok(r.ok)
  const env = P.resolveProviderEnv(r.id)
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:1234')
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'thinkpool-local', 'non-empty token so the SDK never falls back to the host Claude login')
  assert.equal(env.ANTHROPIC_MODEL, 'qwen3-coder')
})

test('resolveProviderEnv: exact ANTHROPIC_* env shape; default → null', () => {
  assert.equal(P.resolveProviderEnv(), null, 'no id → default Claude path')
  assert.equal(P.resolveProviderEnv('anthropic'), null, 'built-in → default Claude path')
  assert.equal(P.resolveProviderEnv('does-not-exist'), null, 'unknown id → null')

  const r = P.addProvider({ name: 'Env', baseUrl: 'https://api.env.io', model: 'm1', key: 'FAKE-envtoken' })
  const env = P.resolveProviderEnv(r.id)
  assert.deepEqual(env, {
    ANTHROPIC_BASE_URL: 'https://api.env.io',
    ANTHROPIC_AUTH_TOKEN: 'FAKE-envtoken',
    ANTHROPIC_MODEL: 'm1',
  })
  // No model → no ANTHROPIC_MODEL key.
  const r2 = P.addProvider({ name: 'NoModel', baseUrl: 'https://api.nm.io', key: 'k2' })
  const env2 = P.resolveProviderEnv(r2.id)
  assert.ok(!('ANTHROPIC_MODEL' in env2))
})

test('resolveProviderRef accepts durable ids and unique visible names/models, but unknown refs fail closed', () => {
  const glm46 = P.addProvider({ name: 'GLM', baseUrl: 'https://api.provider-ref.io', model: 'glm-4.6', key: 'FAKE-ref-46' })
  const glm52 = P.addProvider({ name: 'GLM-5.2', baseUrl: 'https://api.provider-ref.io', model: 'glm-5.2', key: 'FAKE-ref-52' })
  assert.equal(P.resolveProviderRef(glm46.id), glm46.id)
  assert.equal(P.resolveProviderRef('glm'), glm46.id)
  assert.equal(P.resolveProviderRef('GLM-5.2'), glm52.id)
  assert.equal(P.resolveProviderRef('glm-5.2'), glm52.id)
  assert.equal(P.resolveProviderRef('zai'), null, 'a guessed provider slug never falls through to built-in Claude')
  assert.equal(P.resolveProviderRef('anthropic'), 'anthropic')
  P.removeProvider(glm46.id); P.removeProvider(glm52.id)
})

test('announceProviders: name-only, NEVER key or baseUrl', () => {
  const ann = P.announceProviders()
  for (const p of ann) {
    assert.ok('id' in p && 'name' in p && 'model' in p)
    assert.ok(!('key' in p), 'no key in announce')
    assert.ok(!('baseUrl' in p), 'no baseUrl in announce')
    assert.ok(!('keyHint' in p), 'no keyHint in announce')
  }
  const serialized = JSON.stringify(ann)
  assert.ok(!/FAKE-|envtoken|k2|zaikey/.test(serialized), 'no key material anywhere in the announce blob')
})

test('providerNameMap: id→name only, anthropic excluded, drives the room-announce per-lane badge NAME-ONLY', () => {
  const r = P.addProvider({ name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api', model: 'anthropic/claude-3.5-sonnet', key: 'FAKE-sk-or-v1-SECRET' })
  const names = P.providerNameMap()
  assert.equal(names[r.id], 'OpenRouter', 'maps the registered id to its name')
  assert.ok(!('anthropic' in names), 'the built-in is never in the map (default path shows no badge)')
  assert.ok(!/FAKE-|SECRET|sk-or-v1|openrouter\.ai/.test(JSON.stringify(names)), 'no key material in the name map')
  // Replicate the announce per-lane projection expression (bridge.mjs terms map): a lane
  // on a custom provider projects {id,name} NAME-ONLY; built-in/default project nothing.
  const project = (s) => (s.provider && s.provider !== 'anthropic')
    ? { provider: { id: s.provider, name: names[s.provider] || s.provider } } : {}
  const custom = project({ provider: r.id })
  assert.deepEqual(custom, { provider: { id: r.id, name: 'OpenRouter' } })
  assert.ok(!/FAKE-|SECRET|sk-or-v1|openrouter\.ai/.test(JSON.stringify(custom)), 'projection carries NO key or baseUrl')
  assert.deepEqual(project({ provider: 'anthropic' }), {}, 'built-in lane → no badge')
  assert.deepEqual(project({ provider: null }), {}, 'default lane → no badge')
})

// ── addProviderModel — extra models on one key (Max, 2026-07-09) ──────────
// The whole point: the client sends {id, model} and NO key. The clone must pick
// up baseUrl + key host-side from the source row, and the source must be untouched.

test('addProviderModel: clones baseUrl + key onto a new id, source untouched', () => {
  const src = P.addProvider({ name: 'Z.ai GLM 4.6', baseUrl: 'https://api.z.ai/api/anthropic', model: 'glm-4.6', key: 'FAKE-zaikey-0001' })
  assert.ok(src.ok)

  const clone = P.addProviderModel({ id: src.id, model: 'glm-4.5-air' })
  assert.ok(clone.ok && clone.id, 'add-model returned an id')
  assert.notEqual(clone.id, src.id, 'the clone gets a FRESH id')

  // Read the raw registry — the only place the key is allowed to exist.
  const raw = JSON.parse(fs.readFileSync(path.join(DIR, 'providers.json'), 'utf8'))
  const s = raw.find((p) => p.id === src.id)
  const c = raw.find((p) => p.id === clone.id)
  assert.equal(c.key, s.key, 'key copied host-side — the user never retyped it')
  assert.equal(c.baseUrl, s.baseUrl, 'baseUrl copied host-side')
  assert.equal(c.model, 'glm-4.5-air', 'the clone runs the NEW model')
  assert.equal(s.model, 'glm-4.6', 'the SOURCE row is untouched')
  assert.equal(c.name, 'z.ai glm-4.5-air', 'default name uses the provider label so the switch menu groups them')

  // And the masked projection still never leaks the key.
  const listed = P.listProviders().find((p) => p.id === clone.id)
  assert.equal(listed.keyHint, '0001')
  assert.ok(!('key' in listed) && !('baseUrl' in listed), 'list never exposes key or baseUrl')

  // An explicit name wins over the derivation.
  const named = P.addProviderModel({ id: src.id, model: 'glm-4.5', name: 'GLM Cheap' })
  assert.ok(named.ok)
  assert.equal(P.listProviders().find((p) => p.id === named.id).name, 'GLM Cheap')

  P.removeProvider(src.id); P.removeProvider(clone.id); P.removeProvider(named.id)
})

test('addProviderModel: refuses built-in, unknown id, empty model, duplicate pair', () => {
  const src = P.addProvider({ name: 'Z.ai', baseUrl: 'https://api.z.ai/api/anthropic', model: 'glm-4.6', key: 'FAKE-k-9999' })
  // Earlier tests in this file leave rows behind (one shared temp registry), so
  // count RELATIVE to a snapshot — never an absolute row count.
  const before = P.listProviders().length

  // The built-in has no stored key to reuse — there is nothing to clone.
  assert.equal(P.addProviderModel({ id: 'anthropic', model: 'glm-4.6' }).ok, false)
  assert.equal(P.addProviderModel({ id: 'no-such-uuid', model: 'glm-4.6' }).ok, false)
  assert.equal(P.addProviderModel({ id: src.id, model: '' }).ok, false)
  assert.equal(P.addProviderModel({ id: src.id, model: '   ' }).ok, false)
  assert.equal(P.addProviderModel({ id: src.id }).ok, false)

  // Same endpoint + same model = the same row. Refuse rather than render a
  // duplicate menu entry that switches to nothing new.
  const dup = P.addProviderModel({ id: src.id, model: 'glm-4.6' })
  assert.equal(dup.ok, false)
  assert.match(dup.error, /already registered/)

  // None of the refusals wrote a row.
  assert.equal(P.listProviders().length, before, 'no refusal wrote a row')
  P.removeProvider(src.id)
})

test('provider resilience policy: custom exact row can enable then disable a no-fallback Phase-1 preset', () => {
  const added = P.addProvider({ name: 'Resilient', baseUrl: 'https://sentinel-resilience.invalid/api', model: 'resilience-model', key: 'SENTINEL_RESILIENCE_KEY' })
  assert.ok(added.ok)
  const enabled = P.setProviderResiliencePolicy(added.id, true)
  assert.equal(enabled.ok, true)
  assert.equal(enabled.resilience.enabled, true)
  assert.deepEqual(enabled.resilience.fallback, [])

  const raw = JSON.parse(fs.readFileSync(path.join(DIR, 'providers.json'), 'utf8')).find((p) => p.id === added.id)
  assert.equal(raw.resilience.v, 1)
  assert.equal(raw.resilience.enabled, true)
  assert.deepEqual(raw.resilience.fallback, [])
  assert.equal(mode(path.join(DIR, 'providers.json')), 0o600, 'policy write preserves registry mode')

  const disabled = P.setProviderResiliencePolicy(added.id, false)
  assert.equal(disabled.ok, true)
  assert.equal(disabled.resilience.enabled, false)
  P.removeProvider(added.id)
})

test('provider resilience policy: malformed/fallback policy is rejected without writing', () => {
  const added = P.addProvider({ name: 'Policy reject', baseUrl: 'https://policy-reject.invalid', model: 'policy-model', key: 'SENTINEL_POLICY_KEY' })
  assert.ok(added.ok)
  const file = path.join(DIR, 'providers.json')
  const before = fs.readFileSync(file, 'utf8')
  assert.equal(P.setProviderResiliencePolicy(added.id, { v: 99 }).ok, false)
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'malformed policy did not write')
  const fallback = {
    v: 1, enabled: true, timeoutMs: 90000, maxAttempts: 2, retryOn: ['timeout'],
    circuit: { failureThreshold: 3, windowMs: 60000, cooldownMs: 30000 },
    fallback: [{ providerId: 'other', model: 'other-model', allow: true, privacyClass: 'same', costClass: 'same' }],
  }
  assert.equal(P.setProviderResiliencePolicy(added.id, fallback).ok, false)
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'Phase-1 fallback policy did not write')
  P.removeProvider(added.id)
})

test('provider resilience policy: built-in and unknown ids fail closed', () => {
  assert.equal(P.setProviderResiliencePolicy('anthropic', true).ok, false)
  assert.equal(P.setProviderResiliencePolicy('unknown-provider', true).ok, false)
  assert.equal(P.resolveProviderResiliencePolicy('anthropic'), null)
  assert.equal(P.resolveProviderResiliencePolicy('unknown-provider'), null)
})

test('provider resilience policy: clone never inherits enabled consent', () => {
  const src = P.addProvider({ name: 'Clone policy', baseUrl: 'https://clone-policy.invalid', model: 'clone-a', key: 'SENTINEL_CLONE_KEY' })
  assert.ok(P.setProviderResiliencePolicy(src.id, true).ok)
  const clone = P.addProviderModel({ id: src.id, model: 'clone-b' })
  assert.ok(clone.ok)
  const listed = P.listProviders().find((p) => p.id === clone.id)
  assert.equal(listed.resilience.enabled, false)
  assert.deepEqual(listed.resilience.fallback, [])
  P.removeProvider(src.id); P.removeProvider(clone.id)
})

test('provider resilience policy: load persists, resolver is safe and projections omit sentinels', () => {
  const added = P.addProvider({ name: 'Policy target', baseUrl: 'https://sentinel-policy-url.invalid/path', model: 'sentinel-model', key: 'SENTINEL_POLICY_SECRET' })
  assert.ok(P.setProviderResiliencePolicy(added.id, true).ok)
  const persisted = P.loadProviders().find((p) => p.id === added.id)
  assert.equal(persisted.resilience.enabled, true, 'restart/load reads the persisted policy')
  const resolved = P.resolveProviderResiliencePolicy(added.id)
  assert.deepEqual(resolved, {
    policy: P.listProviders().find((p) => p.id === added.id).resilience,
    target: { providerId: added.id, targetProviderName: 'Policy target', actualConfiguredModel: 'sentinel-model' },
  })
  const publicJson = JSON.stringify({ list: P.listProviders(), announce: P.announceProviders(), names: P.providerNameMap(), resolved })
  assert.ok(!/SENTINEL_POLICY_SECRET|sentinel-policy-url\.invalid/i.test(publicJson), 'no key or baseUrl reaches safe projections/resolver')
  P.removeProvider(added.id)
})


// ── provider label + duplicate/in-place behaviour (2026-12-22 review) ──────
test('provider label: saved label wins, known host is exact, unknown custom/loopback is null', () => {
  const saved = P.addProvider({
    name: 'Work Router', provider: '  OpenRouter\u0000  ', baseUrl: 'https://api.z.ai/api/anthropic', key: 'FAKE-label-saved',
  })
  assert.ok(saved.ok)
  assert.equal(P.listProviders().find((p) => p.id === saved.id).provider, 'OpenRouter', 'saved label wins over known host')
  P.removeProvider(saved.id)

  const known = P.addProvider({ name: 'Router', baseUrl: 'https://openrouter.ai/api', key: 'FAKE-label-known' })
  assert.ok(known.ok)
  assert.equal(P.listProviders().find((p) => p.id === known.id).provider, 'OpenRouter', 'known host derives a label')
  P.removeProvider(known.id)

  const lookalike = P.addProvider({ name: 'Private', baseUrl: 'https://openrouter.ai.evil.com/api', key: 'FAKE-label-evil' })
  assert.ok(lookalike.ok)
  assert.equal(P.listProviders().find((p) => p.id === lookalike.id).provider, null, 'look-alike host must not match')
  const serialized = JSON.stringify([
    P.listProviders().find((p) => p.id === lookalike.id),
    P.announceProviders().find((p) => p.id === lookalike.id),
  ])
  assert.ok(!/openrouter\.ai\.evil\.com|FAKE-label-evil|https?:\/\//.test(serialized), 'unknown custom host exposes no hostname, URL or key')
  P.removeProvider(lookalike.id)

  const local = P.addProvider({ name: 'LM Studio', baseUrl: 'http://127.0.0.1:4321', model: 'qwen3-coder' })
  assert.ok(local.ok)
  assert.equal(P.listProviders().find((p) => p.id === local.id).provider, null, 'loopback gets no generic Local label')
  P.removeProvider(local.id)
})

test('provider label: control characters stripped and capped at 60 characters', () => {
  const raw = `  ${'A'.repeat(70)}\nB  `
  const r = P.addProvider({ name: 'Long label', provider: raw, baseUrl: 'https://label-cap.invalid', key: 'FAKE-label-cap' })
  assert.ok(r.ok)
  const listed = P.listProviders().find((p) => p.id === r.id)
  assert.equal(listed.provider, 'A'.repeat(60))
  P.removeProvider(r.id)
})

test('two keys on one endpoint may hold the same model; duplicate check is per key, not endpoint', () => {
  const a = P.addProvider({ name: 'Router A', baseUrl: 'https://openrouter.ai/api', model: 'deepseek/deepseek-v3', key: 'FAKE-two-keys-a' })
  const b = P.addProvider({ name: 'Router B', baseUrl: 'https://openrouter.ai/api', model: 'deepseek/deepseek-v3', key: 'FAKE-two-keys-b' })
  assert.ok(a.ok && b.ok, 'separate keys at the same endpoint may carry the same model')

  assert.equal(P.addProviderModel({ id: a.id, model: 'deepseek/deepseek-v3' }).ok, false, 'same key + same model is refused')
  const a2 = P.addProviderModel({ id: a.id, model: 'deepseek/deepseek-v4' })
  const b2 = P.addProviderModel({ id: b.id, model: 'deepseek/deepseek-v4' })
  assert.ok(a2.ok && b2.ok, 'each key may add the same second model independently')
  assert.equal(P.listProviders().find((p) => p.id === a2.id).provider, 'OpenRouter')
  P.removeProvider(a.id); P.removeProvider(b.id)
  P.removeProvider(a2.id); P.removeProvider(b2.id)
})

test('addProvider refuses duplicate model and second model-less row for the same key+endpoint', () => {
  const first = P.addProvider({ name: 'Router', baseUrl: 'https://openrouter.ai/api', model: 'deepseek/deepseek-v3', key: 'FAKE-dup-row' })
  assert.ok(first.ok)
  assert.equal(P.addProvider({ name: 'Router again', baseUrl: 'https://openrouter.ai/api', model: 'deepseek/deepseek-v3', key: 'FAKE-dup-row' }).ok, false, 'duplicate model refused')

  const blank = P.addProvider({ name: 'Blank key', baseUrl: 'https://openrouter.ai/api', key: 'FAKE-dup-blank' })
  assert.ok(blank.ok)
  assert.equal(P.addProvider({ name: 'Blank key again', baseUrl: 'https://openrouter.ai/api', key: 'FAKE-dup-blank' }).ok, false, 'second modelless row refused')

  P.removeProvider(first.id); P.removeProvider(blank.id)
})

test('addProviderModel fills a lone model-less row in place instead of cloning it', () => {
  const src = P.addProvider({ name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api', key: 'FAKE-fill-place' })
  assert.ok(src.ok)
  const before = P.listProviders().length
  const filled = P.addProviderModel({ id: src.id, model: 'deepseek/deepseek-v3' })
  assert.ok(filled.ok)
  assert.equal(filled.id, src.id, 'the existing row is filled')
  assert.equal(P.listProviders().length, before, 'no extra row was cloned')
  const row = P.listProviders().find((p) => p.id === src.id)
  assert.equal(row.model, 'deepseek/deepseek-v3')

  // Removing the last model removes the key row entirely.
  assert.ok(P.removeProvider(src.id).ok)
  assert.equal(P.listProviders().some((p) => p.id === src.id), false)
})

test('addProviderModel default name uses the provider label, not brandOf(src.name)', () => {
  const src = P.addProvider({
    name: 'Claude Haiku 4.5', baseUrl: 'https://openrouter.ai/api', model: 'anthropic/claude-haiku-4.5', key: 'FAKE-provider-label-name',
  })
  assert.ok(src.ok)
  const added = P.addProviderModel({ id: src.id, model: 'deepseek/deepseek-v4' })
  assert.ok(added.ok)
  const row = P.listProviders().find((p) => p.id === added.id)
  assert.equal(row.provider, 'OpenRouter')
  assert.equal(row.name, 'OpenRouter deepseek/deepseek-v4', 'default name uses the provider label')
  P.removeProvider(src.id); P.removeProvider(added.id)
})


test('providerChoiceLabels lists only keys with a model and uses the provider label', () => {
  assert.equal(P.providerChoiceLabels([
    { id: 'anthropic', name: 'Anthropic (Claude)', model: null },
    { id: 'a', name: 'OpenRouter', model: null },
    { id: 'b', name: 'OpenRouter', model: '  ' },
    { id: 'c', name: 'Claude Haiku 4.5', provider: 'OpenRouter', model: 'deepseek/v4' },
  ]), 'OpenRouter (deepseek/v4)')
})


test('providerNameMap uses the explicit provider label for lane badges', () => {
  const r = P.addProvider({ name: 'Claude Haiku 4.5', provider: 'OpenRouter', baseUrl: 'https://openrouter.ai/api', model: 'anthropic/claude-haiku-4.5', key: 'FAKE-name-map-label' })
  assert.ok(r.ok)
  assert.equal(P.providerNameMap()[r.id], 'OpenRouter')
  P.removeProvider(r.id)
})


test('provider choices resolve back through resolveProviderRef; provider labels are unique-only', () => {
  const a = P.addProvider({ name: 'Claude Haiku 4.5', provider: 'ChoiceRouter', baseUrl: 'https://choice-router.invalid/api', model: 'anthropic/claude-haiku-4.5', key: 'FAKE-choice-resolve-a' })
  assert.ok(a.ok)
  assert.equal(P.resolveProviderRef('ChoiceRouter'), a.id, 'unique model-bearing provider label resolves')

  const a2 = P.addProviderModel({ id: a.id, model: 'deepseek/deepseek-v4' })
  assert.ok(a2.ok)
  assert.equal(P.resolveProviderRef('ChoiceRouter'), null, 'ambiguous provider label stays null, never builtin')
  const entries = P.providerChoiceEntries(P.listProviders()).filter((e) => e.id === a.id || e.id === a2.id)
  assert.equal(entries.length, 2)
  for (const entry of entries) assert.equal(P.resolveProviderRef(entry.label), entry.id, `choice "${entry.label}" resolves`)

  // Two keys on the same provider/model must still list unique resolvable labels.
  const k1 = P.addProvider({ name: 'Work Key', provider: 'TwoKeyRouter', baseUrl: 'https://two-key-router.invalid/api', model: 'deepseek/shared', key: 'FAKE-choice-two-keys-a' })
  const k2 = P.addProvider({ name: 'Play Key', provider: 'TwoKeyRouter', baseUrl: 'https://two-key-router.invalid/api', model: 'deepseek/shared', key: 'FAKE-choice-two-keys-b' })
  assert.ok(k1.ok && k2.ok)
  const pair = P.providerChoiceEntries(P.listProviders()).filter((e) => e.id === k1.id || e.id === k2.id)
  assert.equal(new Set(pair.map((e) => e.label.toLocaleLowerCase())).size, 2, 'listed labels are unique')
  for (const entry of pair) assert.equal(P.resolveProviderRef(entry.label), entry.id)
  assert.equal(P.resolveProviderRef('TwoKeyRouter'), null, 'provider label now has multiple model rows')
  assert.equal(P.resolveProviderRef('never-registered'), null, 'unknown stays null, never builtin')

  // Every label in the flat prompt string resolves back to a registered row.
  const labels = P.providerChoiceLabels().split(', ')
  const allEntries = P.providerChoiceEntries(P.listProviders())
  for (const entry of allEntries) {
    assert.ok(labels.includes(entry.label))
    assert.equal(P.resolveProviderRef(entry.label), entry.id)
  }

  for (const id of [a.id, a2.id, k1.id, k2.id]) P.removeProvider(id)
})

test('addProvider refuses re-adding a key without a model and fills a blank row when given one', () => {
  const first = P.addProvider({ name: 'OpenRouter', provider: 'OpenRouter', baseUrl: 'https://openrouter.ai/api', model: 'deepseek/v4', key: 'FAKE-readd-modeled' })
  assert.ok(first.ok)
  const before = P.listProviders().length
  const readd = P.addProvider({ name: 'OpenRouter', provider: 'OpenRouter', baseUrl: 'https://openrouter.ai/api', key: 'FAKE-readd-modeled' })
  assert.equal(readd.ok, false)
  assert.match(readd.error, /already on the bridge/i)
  assert.equal(P.listProviders().length, before, 'no hidden blank row written')
  P.removeProvider(first.id)

  const blank = P.addProvider({ name: 'OpenRouter', provider: 'OpenRouter', baseUrl: 'https://openrouter.ai/api', key: 'FAKE-readd-blank' })
  assert.ok(blank.ok)
  const beforeFill = P.listProviders().length
  const filled = P.addProvider({ name: 'OpenRouter', provider: 'OpenRouter', baseUrl: 'https://openrouter.ai/api', model: 'deepseek/v4', key: 'FAKE-readd-blank' })
  assert.ok(filled.ok)
  assert.equal(filled.id, blank.id, 're-adding with a model fills the existing blank row')
  assert.equal(P.listProviders().length, beforeFill, 'no extra row cloned')
  const row = P.listProviders().find((p) => p.id === blank.id)
  assert.equal(row.model, 'deepseek/v4')
  assert.equal(row.provider, 'OpenRouter')
  assert.equal(row.name, 'OpenRouter deepseek/v4')
  P.removeProvider(blank.id)
})

test('addProviderModel fills a blank row with the default provider+model name when no display name is passed', () => {
  const blank = P.addProvider({ name: 'OpenRouter', provider: 'OpenRouter', baseUrl: 'https://openrouter.ai/api', key: 'FAKE-fill-default-name' })
  assert.ok(blank.ok)
  const filled = P.addProviderModel({ id: blank.id, model: 'deepseek/v4' })
  assert.ok(filled.ok)
  const row = P.listProviders().find((p) => p.id === blank.id)
  assert.equal(row.name, 'OpenRouter deepseek/v4')
  P.removeProvider(blank.id)

  const named = P.addProvider({ name: 'OpenRouter', provider: 'OpenRouter', baseUrl: 'https://openrouter.ai/api', key: 'FAKE-fill-explicit-name' })
  assert.ok(named.ok)
  assert.ok(P.addProviderModel({ id: named.id, model: 'deepseek/v4', name: 'My Display Name' }).ok)
  assert.equal(P.listProviders().find((p) => p.id === named.id).name, 'My Display Name')
  P.removeProvider(named.id)
})

test('claudeProviderTargetRefusal refuses a model-less custom key without a model but allows an explicit target', () => {
  const blank = P.addProvider({ name: 'OpenRouter', provider: 'OpenRouter', baseUrl: 'https://openrouter.ai/api', key: 'FAKE-target-refusal' })
  assert.ok(blank.ok)
  const refusal = P.claudeProviderTargetRefusal({ provider: blank.id })
  assert.match(refusal || '', /no model configured/i)
  assert.match(refusal || '', /OpenRouter/)
  assert.match(P.claudeProviderTargetRefusal({ provider: blank.id, model: 'claude-opus-4-8' }) || '', /no model configured/i)
  assert.equal(P.claudeProviderTargetRefusal({ provider: blank.id, model: 'deepseek/v4' }), null, 'explicit non-Claude model is a target')
  assert.equal(P.claudeProviderTargetRefusal({ provider: 'anthropic' }), null, 'built-in path is never refused')
  assert.ok(P.addProviderModel({ id: blank.id, model: 'deepseek/v4' }).ok)
  assert.equal(P.claudeProviderTargetRefusal({ provider: blank.id }), null, 'configured row model is a target')
  P.removeProvider(blank.id)
})
