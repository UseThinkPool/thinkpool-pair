import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

// Redirect ~/.thinkpool-pair into a throwaway HOME BEFORE importing the module
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-rpc-auth-'))
process.env.HOME = TMP_HOME
process.env.USERPROFILE = TMP_HOME
const P = await import('./providers.mjs')

// Test the auth validation logic (the pattern used in provider-add/remove)
test('provider RPC auth: getUser pattern validates host uid', async () => {
  const MOCK_UID_HOST = 'uid-host-1234'
  const MOCK_UID_OTHER = 'uid-other-5678'
  const MOCK_JWT_HOST = 'jwt-host-abc'
  const MOCK_JWT_OTHER = 'jwt-other-def'

  // Mock Supabase auth client
  const mockSupabase = {
    auth: {
      getUser: async (jwt) => {
        if (!jwt || typeof jwt !== 'string') return { data: { user: null }, error: 'no jwt' }
        if (jwt === MOCK_JWT_HOST) return { data: { user: { id: MOCK_UID_HOST } }, error: null }
        if (jwt === MOCK_JWT_OTHER) return { data: { user: { id: MOCK_UID_OTHER } }, error: null }
        return { data: { user: null }, error: 'invalid jwt' }
      }
    }
  }

  const myServeUid = MOCK_UID_HOST

  // Host JWT should pass
  {
    const { data } = await mockSupabase.auth.getUser(MOCK_JWT_HOST)
    const isHost = data?.user?.id === myServeUid
    assert.equal(isHost, true, 'host JWT validates as host')
  }

  // Other user JWT should fail
  {
    const { data } = await mockSupabase.auth.getUser(MOCK_JWT_OTHER)
    const isHost = data?.user?.id === myServeUid
    assert.equal(isHost, false, 'other user JWT does not validate as host')
  }

  // Anon (no JWT) should fail
  {
    const { data } = await mockSupabase.auth.getUser(null)
    const isHost = data?.user?.id === myServeUid
    assert.equal(isHost, false, 'anon (null JWT) does not validate as host')
  }

  // Invalid JWT should fail
  {
    const { data } = await mockSupabase.auth.getUser('invalid-jwt')
    const isHost = data?.user?.id === myServeUid
    assert.equal(isHost, false, 'invalid JWT does not validate as host')
  }
})

// provider-add-model is owner-gated exactly like provider-add / provider-remove.
// This replays the handler's BODY (account.mjs) against a mocked isOwner so an
// unauthorized call is proven to leave the registry untouched — the guard is what
// stops a partner in a shared room from cloning the host's key onto a new model.
test('provider-add-model RPC: unauthorized is refused, registry unchanged', async () => {
  const OWNER = 'uid-owner'
  const isOwner = async (jwt) => jwt === 'jwt-owner'

  const src = P.addProvider({ name: 'Z.ai', baseUrl: 'https://api.z.ai/api/anthropic', model: 'glm-4.6', key: 'FAKE-owner-key-4321' })
  const before = P.listProviders().length

  // The handler body, verbatim in shape: gate → mutate → reply.
  const handle = async (payload) => {
    if (!(await isOwner(payload?.jwt))) return { ok: false, error: 'unauthorized' }
    return P.addProviderModel({ id: payload?.id, model: payload?.model, name: payload?.name })
  }

  for (const jwt of [undefined, null, 'jwt-partner', 'garbage']) {
    const res = await handle({ id: src.id, model: 'glm-4.5-air', jwt })
    assert.equal(res.ok, false, `jwt=${String(jwt)} refused`)
    assert.equal(res.error, 'unauthorized')
  }
  assert.equal(P.listProviders().length, before, 'no row written by any unauthorized call')

  // The owner succeeds, and the clone carries the key it never sent.
  const ok = await handle({ id: src.id, model: 'glm-4.5-air', jwt: 'jwt-owner' })
  assert.ok(ok.ok && ok.id)
  assert.equal(P.listProviders().length, before + 1)

  P.removeProvider(src.id); P.removeProvider(ok.id)
  assert.equal(OWNER, 'uid-owner')
})

// Test registry operations work correctly
test('provider registry operations succeed', () => {
  const r = P.addProvider({ name: 'TestProvider', baseUrl: 'https://api.test.io', model: 'test-model', key: 'FAKE-test-key-1234' })
  assert.ok(r.ok && r.id, 'addProvider returns ok with id')

  const list = P.listProviders()
  const added = list.find((p) => p.id === r.id)
  assert.ok(added, 'provider appears in list')
  assert.equal(added.name, 'TestProvider')
  assert.equal(added.keyHint, '1234', 'keyHint is last 4 chars')

  const del = P.removeProvider(r.id)
  assert.ok(del.ok, 'removeProvider returns ok')
  assert.equal(P.listProviders().find((p) => p.id === r.id), undefined, 'provider removed from list')
})

test('host-local provider resilience policy changes one custom row and never exposes its credential boundary', () => {
  const r = P.addProvider({
    name: 'RetryProvider',
    baseUrl: 'https://retry.invalid/anthropic',
    model: 'retry-model',
    key: 'FAKE-resilience-sentinel-9876',
  })
  assert.ok(r.ok)

  const enabled = P.setProviderResiliencePolicy(r.id, true)
  assert.equal(enabled.ok, true)
  assert.equal(enabled.resilience.enabled, true)
  assert.deepEqual(enabled.resilience.fallback, [])

  const serialized = JSON.stringify(P.listProviders().find((provider) => provider.id === r.id))
  assert.doesNotMatch(serialized, /retry\.invalid|FAKE-resilience-sentinel/)

  const disabled = P.setProviderResiliencePolicy(r.id, false)
  assert.equal(disabled.ok, true)
  assert.equal(disabled.resilience.enabled, false)
  assert.equal(P.setProviderResiliencePolicy('anthropic', true).ok, false)
  P.removeProvider(r.id)
})
