import { test } from 'node:test'
import assert from 'node:assert/strict'
import { reapTerminalRow } from './reap-terminal.mjs'

// Harness for the bridge-side row reap (docs/specs/2026-07-04-structured-terminal-durability.md
// §Bridge-side reap). Invariant under test: a cleanly-closed structured lane's code_terminals
// row is deleted by the BRIDGE within seconds, regardless of any client tab being open — but
// NEVER during teardown / stand-down / restart (dormant lanes are the feature).

const URL = 'https://proj.supabase.co'
const ANON = 'anon-key-abc'
const TOKEN = 'owner-jwt-xyz'
const ID = 'a1b2c3d4-0000-4444-8888-ffff00001111'

// A fetch stub that records every call and returns a 204 (Supabase DELETE success shape).
function recordingFetch (impl) {
  const calls = []
  const fn = async (url, opts) => { calls.push({ url, opts }); return impl ? impl(url, opts) : { ok: true, status: 200 } }
  fn.calls = calls
  return fn
}

test('clean close → long-running member RPC fired with terminal id + auth headers', async () => {
  const f = recordingFetch()
  const r = await reapTerminalRow({ id: ID, token: TOKEN, supabaseUrl: URL, anonKey: ANON, shuttingDown: false, fetchImpl: f })
  assert.equal(r.reaped, true)
  assert.equal(r.reason, 'ok')
  assert.equal(f.calls.length, 1, 'exactly one REST call')
  const { url, opts } = f.calls[0]
  assert.equal(url, `${URL}/rest/v1/rpc/delete_code_terminal`)
  assert.equal(opts.method, 'POST')
  assert.equal(opts.headers.apikey, ANON)
  assert.equal(opts.headers.Authorization, `Bearer ${TOKEN}`, 'authed as the room member — RLS code_terminals_member_delete')
  assert.equal(opts.headers['Content-Type'], 'application/json')
  assert.deepEqual(JSON.parse(opts.body), { p_terminal: ID })
})

test('stand-down / restart / shutdown → NO delete (dormant lanes preserved)', async () => {
  const f = recordingFetch()
  // A valid token + id, but shuttingDown is set — a late cleanupFlowLanes timer must NOT reap.
  const r = await reapTerminalRow({ id: ID, token: TOKEN, supabaseUrl: URL, anonKey: ANON, shuttingDown: true, fetchImpl: f })
  assert.equal(r.reaped, false)
  assert.equal(r.reason, 'shutdown')
  assert.equal(f.calls.length, 0, 'no REST call issued during teardown')
})

test('anon bridge (no token) → NO delete (client reap #205 covers it)', async () => {
  const f = recordingFetch()
  const r = await reapTerminalRow({ id: ID, token: null, supabaseUrl: URL, anonKey: ANON, fetchImpl: f })
  assert.equal(r.reaped, false)
  assert.equal(r.reason, 'anon')
  assert.equal(f.calls.length, 0)
})

test('missing id → NO delete, no throw', async () => {
  const f = recordingFetch()
  const r = await reapTerminalRow({ id: undefined, token: TOKEN, supabaseUrl: URL, anonKey: ANON, fetchImpl: f })
  assert.equal(r.reaped, false)
  assert.equal(r.reason, 'no-id')
  assert.equal(f.calls.length, 0)
})

test('delete failure is swallowed — the close is never broken by a reap error', async () => {
  const boom = recordingFetch(() => { throw new Error('ECONNRESET') })
  let r
  await assert.doesNotReject(async () => { r = await reapTerminalRow({ id: ID, token: TOKEN, supabaseUrl: URL, anonKey: ANON, fetchImpl: boom }) })
  assert.equal(r.reaped, false)
  assert.equal(r.reason, 'error')
  assert.match(r.error, /ECONNRESET/)
  assert.equal(boom.calls.length, 1, 'it did attempt the delete before failing')
})

test('non-2xx RPC is an honest cleanup failure with its database detail', async () => {
  const unavailable = recordingFetch(() => ({ ok: false, status: 503, statusText: 'Service Unavailable', text: async () => 'statement timeout' }))
  const failures = []
  let r
  await assert.doesNotReject(async () => { r = await reapTerminalRow({ id: ID, token: TOKEN, supabaseUrl: URL, anonKey: ANON, fetchImpl: unavailable, onFailure: (failure) => failures.push(failure) }) })
  assert.deepEqual(r, { reaped: false, reason: 'error', error: 'HTTP 503 Service Unavailable: statement timeout', status: 503 })
  assert.deepEqual(failures, [r], 'the fire-and-forget bridge wrapper has an honest failure signal to log')
  assert.equal(unavailable.calls.length, 1, 'the bounded best-effort path makes one DELETE attempt')
})

test('a failing cleanup observer cannot reject the fire-and-forget close', async () => {
  const unavailable = recordingFetch(() => ({ ok: false, status: 401, statusText: 'Unauthorized', text: async () => '' }))
  const r = await reapTerminalRow({
    id: ID, token: TOKEN, supabaseUrl: URL, anonKey: ANON, fetchImpl: unavailable,
    onFailure: () => { throw new Error('observer must be isolated') },
  })
  assert.deepEqual(r, { reaped: false, reason: 'error', error: 'HTTP 401 Unauthorized', status: 401 })
  assert.equal(unavailable.calls.length, 1)
})

test('id stays in the JSON body (defensive — never interpolate input into the endpoint)', async () => {
  const f = recordingFetch()
  await reapTerminalRow({ id: 'a b/c', token: TOKEN, supabaseUrl: URL, anonKey: ANON, fetchImpl: f })
  assert.equal(f.calls[0].url, `${URL}/rest/v1/rpc/delete_code_terminal`)
  assert.deepEqual(JSON.parse(f.calls[0].opts.body), { p_terminal: 'a b/c' })
})
