/* supabase-key.test.mjs — the resolution ORDER and the shape VALIDATION.
 *
 * These two properties are the whole point of the module:
 *
 *   ORDER      env → fresh cache → network → stale cache → baked literal
 *              A rotation must be repairable by a SERVER-side change alone, so
 *              a reachable network must beat the baked literal. A fresh cache
 *              must beat the network so boot stays fast and offline-tolerant.
 *
 *   VALIDATION a service-shaped key must NEVER be adopted — least of all from
 *              the network, which is the one input we do not control. A bridge
 *              running an RLS-bypassing key on a user's laptop is the worst
 *              outcome in this file's blast radius.
 *
 * No real key value appears here. The fixtures are obvious dummies.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { classifyKey, isClientSafeKey } from './key-shape.mjs'
import { resolveAnonKey, BAKED_ANON_KEY } from './supabase-key.mjs'

const URL_ = 'https://project.supabase.co'
const PUBLISHABLE = 'sb_publishable_DUMMY_FIXTURE'
const SECRET = 'sb_secret_DUMMY_FIXTURE'

// Build a syntactically real JWT with an arbitrary role claim (no valid signature —
// classifyKey reads the payload, it does not verify; verification is Supabase's job).
const jwt = (role) => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ iss: 'supabase', role })}.sig_not_verified`
}
const ANON_JWT = jwt('anon')
const SERVICE_JWT = jwt('service_role')

// ── shape validation ───────────────────────────────────────────────────────
test('classifyKey names every shape it must distinguish', () => {
  assert.equal(classifyKey(PUBLISHABLE), 'publishable')
  assert.equal(classifyKey(SECRET), 'secret')
  assert.equal(classifyKey(ANON_JWT), 'anon-jwt')
  assert.equal(classifyKey(SERVICE_JWT), 'service-jwt')
  assert.equal(classifyKey('garbage'), 'invalid')
  assert.equal(classifyKey(''), 'invalid')
  assert.equal(classifyKey(null), 'invalid')
  assert.equal(classifyKey('eyJ.only.two'), 'invalid') // eyJ-prefixed but not decodable
})

test('isClientSafeKey admits publishable + anon, refuses both service shapes', () => {
  assert.equal(isClientSafeKey(PUBLISHABLE), true)
  assert.equal(isClientSafeKey(ANON_JWT), true)
  assert.equal(isClientSafeKey(SECRET), false)
  assert.equal(isClientSafeKey(SERVICE_JWT), false)
  assert.equal(isClientSafeKey(undefined), false)
})

// ── resolution order ───────────────────────────────────────────────────────
const neverFetch = () => { throw new Error('network must not be reached') }
const noCache = () => null
const sink = () => {}

test('ORDER 1 — env wins over cache, network and the baked literal', async () => {
  const r = await resolveAnonKey({
    env: { TP_SUPABASE_ANON: PUBLISHABLE },
    supabaseUrl: URL_,
    fetchImpl: neverFetch,
    readCache: () => ({ key: ANON_JWT, url: URL_, at: Date.now() }),
    writeCache: sink,
  })
  assert.equal(r.source, 'env')
  assert.equal(r.key, PUBLISHABLE)
})

test('ORDER 2 — a fresh cache wins over the network', async () => {
  const r = await resolveAnonKey({
    env: {},
    supabaseUrl: URL_,
    fetchImpl: neverFetch,
    readCache: () => ({ key: PUBLISHABLE, url: URL_, at: Date.now() }),
    writeCache: sink,
    ttlMs: 60_000,
    now: () => Date.now(),
  })
  assert.equal(r.source, 'cache')
  assert.equal(r.key, PUBLISHABLE)
})

test('ORDER 3 — no cache → the network key is adopted AND cached', async () => {
  let wrote = null
  const r = await resolveAnonKey({
    env: {},
    supabaseUrl: URL_,
    readCache: noCache,
    writeCache: (rec) => { wrote = rec },
    fetchImpl: async () => new Response(
      JSON.stringify({ supabaseUrl: URL_, supabaseAnonKey: PUBLISHABLE }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  })
  assert.equal(r.source, 'network')
  assert.equal(r.key, PUBLISHABLE)
  assert.equal(wrote.key, PUBLISHABLE)
  assert.equal(wrote.url, URL_)
})

test('ORDER 4 — network down + stale cache → the stale cache, not the literal', async () => {
  const r = await resolveAnonKey({
    env: {},
    supabaseUrl: URL_,
    readCache: () => ({ key: PUBLISHABLE, url: URL_, at: 0 }), // long expired
    writeCache: sink,
    ttlMs: 1000,
    fetchImpl: async () => { throw new Error('offline') },
  })
  assert.equal(r.source, 'stale-cache')
  assert.equal(r.key, PUBLISHABLE)
})

test('ORDER 5 — network down + no cache → the baked literal (never a hard failure)', async () => {
  const r = await resolveAnonKey({
    env: {}, supabaseUrl: URL_, readCache: noCache, writeCache: sink,
    fetchImpl: async () => { throw new Error('offline') },
  })
  assert.equal(r.source, 'baked')
  assert.equal(r.key, BAKED_ANON_KEY)
})

// ── the security property ──────────────────────────────────────────────────
test('a service-shaped key from the NETWORK is refused, and we fall back', async () => {
  for (const evil of [SECRET, SERVICE_JWT]) {
    const r = await resolveAnonKey({
      env: {}, supabaseUrl: URL_, readCache: noCache, writeCache: sink,
      fetchImpl: async () => new Response(
        JSON.stringify({ supabaseUrl: URL_, supabaseAnonKey: evil }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    })
    assert.equal(r.source, 'baked', `must refuse ${classifyKey(evil)} from the network`)
    assert.notEqual(r.key, evil)
  }
})

test('a service-shaped key in TP_SUPABASE_ANON throws — loudly, naming the var', async () => {
  await assert.rejects(
    () => resolveAnonKey({ env: { TP_SUPABASE_ANON: SECRET }, supabaseUrl: URL_, readCache: noCache, writeCache: sink }),
    (e) => /TP_SUPABASE_ANON/.test(e.message) && /client-safe/i.test(e.message),
  )
})

test('a key minted for a DIFFERENT project is refused', async () => {
  const r = await resolveAnonKey({
    env: {}, supabaseUrl: URL_, readCache: noCache, writeCache: sink,
    fetchImpl: async () => new Response(
      JSON.stringify({ supabaseUrl: 'https://someone-else.supabase.co', supabaseAnonKey: PUBLISHABLE }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  })
  assert.equal(r.source, 'baked')
})

test('a service-shaped key in the CACHE file is refused (tampered/rolled-back cache)', async () => {
  const r = await resolveAnonKey({
    env: {}, supabaseUrl: URL_,
    readCache: () => ({ key: SECRET, url: URL_, at: Date.now() }),
    writeCache: sink,
    fetchImpl: async () => { throw new Error('offline') },
  })
  assert.equal(r.source, 'baked')
  assert.notEqual(r.key, SECRET)
})

test('no key material is ever logged — only the source and the shape', async () => {
  const lines = []
  await resolveAnonKey({
    env: {}, supabaseUrl: URL_, readCache: noCache, writeCache: sink,
    log: (m) => lines.push(String(m)),
    fetchImpl: async () => new Response(
      JSON.stringify({ supabaseUrl: URL_, supabaseAnonKey: PUBLISHABLE }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  })
  const joined = lines.join('\n')
  assert.ok(!joined.includes(PUBLISHABLE), 'resolved key must not appear in any log line')
  assert.ok(!joined.includes(BAKED_ANON_KEY), 'baked key must not appear in any log line')
})

// ── integration: the ROTATION SIMULATION over a real socket ────────────────
// A real HTTP server stands in for /api/config and serves a key that is NOT the
// baked literal. This is the property the whole change exists for: a rotated key
// reaches an already-installed bridge with no republish.
const listen = (handler) => new Promise((res) => {
  const s = http.createServer(handler)
  s.listen(0, '127.0.0.1', () => res({ s, base: `http://127.0.0.1:${s.address().port}` }))
})

test('ROTATION — a live config surface serving a different key beats the baked literal', async () => {
  const ROTATED = 'sb_publishable_ROTATED_ON_THE_SERVER'
  const { s, base } = await listen((req, res) => {
    assert.equal(req.url, '/api/config')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ supabaseUrl: URL_, supabaseAnonKey: ROTATED }))
  })
  try {
    const r = await resolveAnonKey({
      env: {}, supabaseUrl: URL_, webBase: base, readCache: noCache, writeCache: sink,
    })
    assert.equal(r.source, 'network')
    assert.equal(r.key, ROTATED)
    assert.notEqual(r.key, BAKED_ANON_KEY, 'the literal must have been superseded')
  } finally { s.close() }
})

test('ROTATION — when that surface dies, the bridge still boots on the literal', async () => {
  const { s, base } = await listen(() => {})
  await new Promise((r) => s.close(r)) // port now closed → connection refused
  const r = await resolveAnonKey({
    env: {}, supabaseUrl: URL_, webBase: base, readCache: noCache, writeCache: sink, timeoutMs: 300,
  })
  assert.equal(r.source, 'baked')
  assert.equal(r.key, BAKED_ANON_KEY)
})

test('a hanging config surface cannot hang the bridge boot', async () => {
  const { s, base } = await listen(() => { /* never responds */ })
  try {
    const t0 = Date.now()
    const r = await resolveAnonKey({
      env: {}, supabaseUrl: URL_, webBase: base, readCache: noCache, writeCache: sink, timeoutMs: 250,
    })
    assert.equal(r.source, 'baked')
    assert.ok(Date.now() - t0 < 3000, 'must abort on the timeout, not hang')
  } finally { s.close() }
})
