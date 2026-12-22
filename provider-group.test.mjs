import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

// Throwaway HOME before importing — never touch the real registry / keypair
// (feedback_no_clobber_real_creds_in_tests).
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-pgroup-'))
process.env.HOME = TMP_HOME
process.env.USERPROFILE = TMP_HOME
const P = await import('./providers.mjs')

const ZAI = 'https://api.z.ai/api/anthropic'
const KEY = 'FAKE-zaikey-0001'

test('bridgeHostId is stable, distinct, and exposes no public-key material', () => {
  const a = P.bridgeHostId('public-key-a')
  assert.equal(a, P.bridgeHostId('public-key-a'))
  assert.notEqual(a, P.bridgeHostId('public-key-b'))
  assert.match(a, /^[0-9a-f]{32}$/)
  assert.ok(!a.includes('public-key'))
})

test('providerGroup: same endpoint + same key → same group; either differing → different', () => {
  const g = (baseUrl, key) => P.providerGroup({ id: 'x', baseUrl, key })

  assert.equal(g(ZAI, KEY), g(ZAI, KEY), 'deterministic')
  assert.notEqual(g(ZAI, KEY), g(ZAI, 'OTHER-KEY'), 'different key → different group')
  assert.notEqual(g(ZAI, KEY), g('https://openrouter.ai/api', KEY), 'different endpoint → different group')

  // The built-in has no key to group on.
  assert.equal(P.providerGroup({ id: 'anthropic' }), 'anthropic')

  // NUL separation: ("https://a.io/x","key") must not collide with ("https://a.io/xkey","").
  assert.notEqual(g('https://a.io/x', 'key'), g('https://a.io/xkey', ''))

  // It is a DIGEST — never the key or the url.
  const tok = g(ZAI, KEY)
  assert.match(tok, /^[0-9a-f]{12}$/)
  assert.ok(!tok.includes('0001') && !tok.includes('z.ai'))
})

test('the exact case Max hit: two models on one z.ai key are ONE group', () => {
  // Names share no whitespace token, so the old brandKey grouping split them:
  //   brandKey("GLM") = "glm"   vs   brandKey("GLM-5.2") = "glm5.2"
  const a = P.addProvider({ name: 'GLM', baseUrl: ZAI, model: 'glm-4.6', key: KEY })
  const b = P.addProviderModel({ id: a.id, model: 'glm-5.2', name: 'GLM-5.2' })
  assert.ok(a.ok && b.ok)

  const list = P.listProviders()
  const ga = list.find((p) => p.id === a.id).group
  const gb = list.find((p) => p.id === b.id).group
  assert.equal(ga, gb, 'one endpoint + one key → one group, whatever the names')
  assert.equal(list.find((p) => p.id === 'anthropic').group, 'anthropic')

  // Announce carries the group too — and STILL no key, no baseUrl.
  const ann = P.announceProviders()
  assert.equal(ann.find((p) => p.id === a.id).group, ga)
  assert.ok(!/FAKE-|0001|https?:|api\.z\.ai/.test(JSON.stringify(ann)), 'announce leaks neither key nor url')
  assert.equal(ann.find((p) => p.id === a.id).provider, 'z.ai', 'provider label rides the announce')

  // sameProviderEnv is the switch-path predicate.
  assert.equal(P.sameProviderEnv(a.id, b.id), true, 'glm-4.6 ↔ glm-5.2 share an env')
  assert.equal(P.sameProviderEnv(a.id, 'anthropic'), false, 'custom ↔ built-in never shares an env')
  assert.equal(P.sameProviderEnv('anthropic', 'anthropic'), true)
  assert.equal(P.sameProviderEnv(a.id, 'no-such-id'), false, 'unknown id is never same-env')
  assert.equal(P.sameProviderEnv(a.id, null), false)

  // A row on a DIFFERENT key is a different provider even at the same endpoint.
  const other = P.addProvider({ name: 'GLM other account', baseUrl: ZAI, model: 'glm-4.6', key: 'FAKE-second-key' })
  assert.equal(P.sameProviderEnv(a.id, other.id), false, 'same endpoint, different key → NOT same env')

  assert.equal(P.providerModel(b.id), 'glm-5.2')
  assert.equal(P.providerModel('anthropic'), null)

  P.removeProvider(a.id); P.removeProvider(b.id); P.removeProvider(other.id)
})

test('respawn must not carry the old provider\'s model across a switch', () => {
  // Reproduces the two failures the carry caused, through effectiveLaneModel — the
  // function openStructured actually calls. respawnStructured now omits `model`, so
  // the target's CONFIGURED model wins.
  const a = P.addProvider({ name: 'GLM', baseUrl: ZAI, model: 'glm-4.6', key: KEY })
  const b = P.addProviderModel({ id: a.id, model: 'glm-5.2', name: 'GLM-5.2' })
  const cfg = (id) => P.resolveProviderEnv(id)?.ANTHROPIC_MODEL

  // (1) GLM → GLM-5.2 used to pin back to glm-4.6 (Max: "still shows 4.6").
  assert.equal(
    P.effectiveLaneModel({ provider: b.id, model: undefined, configuredModel: cfg(b.id) }),
    'glm-5.2',
    'no carried model → target provider’s configured model',
  )
  assert.equal(
    P.effectiveLaneModel({ provider: b.id, model: 'glm-4.6', configuredModel: cfg(b.id) }),
    'glm-4.6',
    'a carried non-Claude id WOULD still be honoured — which is exactly why respawn omits it',
  )

  // (2) GLM → Anthropic used to send a glm id to Anthropic.
  assert.equal(
    P.effectiveLaneModel({ provider: 'anthropic', model: undefined, configuredModel: undefined }),
    undefined,
    'no carried model into Anthropic → SDK default, never a glm id',
  )

  P.removeProvider(a.id); P.removeProvider(b.id)
})
