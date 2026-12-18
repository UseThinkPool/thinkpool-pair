import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { reconcileTerminalRows } from './terminal-row-reconcile.mjs'

const BASE = 'https://project.supabase.co'
const ROOM = 'ROOM1234'
const HOST = 'host-fingerprint-a'
const TOKEN = 'member-token'
const ANON = 'anon-key'

function fakeFetch (rows, { listStatus = 200, deleteStatus = 200 } = {}) {
  const calls = []
  const fn = async (url, options = {}) => {
    calls.push({ url, options })
    if (url.includes('/rpc/delete_code_terminal')) return { ok: deleteStatus < 300, status: deleteStatus, text: async () => '' }
    return { ok: listStatus < 300, status: listStatus, json: async () => rows }
  }
  fn.calls = calls
  return fn
}

test('post-restore reconcile preserves own missing rows as dormant evidence', async () => {
  const fetchImpl = fakeFetch([
    { id: 'live', host_id: HOST },
    { id: 'stale-a', host_id: HOST },
    { id: 'stale-b', host_id: HOST },
  ])
  const result = await reconcileTerminalRows({
    room: ROOM, hostId: HOST, liveIds: ['live'], token: TOKEN,
    supabaseUrl: BASE, anonKey: ANON, fetchImpl,
  })
  assert.deepEqual(result, { reason: 'ok', reaped: [], dormant: ['stale-a', 'stale-b'] })
  assert.equal(fetchImpl.calls.length, 1)
  assert.match(fetchImpl.calls[0].url, /session_code=eq\.ROOM1234/)
  assert.match(fetchImpl.calls[0].url, /host_id=eq\.host-fingerprint-a/)
  assert.doesNotMatch(fetchImpl.calls[0].url, /rpc\/delete_code_terminal/)
})

test('bridge wiring reconciles only after the disk restore path', () => {
  const source = readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
  const restore = source.indexOf('const all = loadAll(room)')
  const reconcile = source.indexOf('void reconcileTerminalRows()', restore)
  assert.ok(restore >= 0, 'bridge still restores the durable session roster')
  assert.ok(reconcile > restore, 'stale-row reconciliation is ordered after restore')
})

test('foreign and null host rows cannot enter the delete set defensively', async () => {
  const fetchImpl = fakeFetch([
    { id: 'foreign', host_id: 'host-fingerprint-b' },
    { id: 'legacy', host_id: null },
  ])
  const result = await reconcileTerminalRows({
    room: ROOM, hostId: HOST, liveIds: [], token: TOKEN,
    supabaseUrl: BASE, anonKey: ANON, fetchImpl,
  })
  assert.deepEqual(result, { reason: 'ok', reaped: [], dormant: [] })
  assert.equal(fetchImpl.calls.length, 1)
})

test('shutdown, anonymous, missing-room and missing-host guards perform no I/O', async () => {
  for (const input of [
    { shuttingDown: true, token: TOKEN, room: ROOM, hostId: HOST, reason: 'shutdown' },
    { token: null, room: ROOM, hostId: HOST, reason: 'anon' },
    { token: TOKEN, room: null, hostId: HOST, reason: 'no-room' },
    { token: TOKEN, room: ROOM, hostId: null, reason: 'no-host-id' },
  ]) {
    const fetchImpl = fakeFetch([])
    const result = await reconcileTerminalRows({ ...input, supabaseUrl: BASE, anonKey: ANON, fetchImpl })
    assert.deepEqual(result, { reason: input.reason, reaped: [] })
    assert.equal(fetchImpl.calls.length, 0)
  }
})

test('list HTTP failures are honest and never throw', async () => {
  const listFail = fakeFetch([], { listStatus: 503 })
  const observed = []
  const listed = await reconcileTerminalRows({
    room: ROOM, hostId: HOST, token: TOKEN, supabaseUrl: BASE, anonKey: ANON,
    fetchImpl: listFail, onFailure: (failure) => observed.push(failure),
  })
  assert.deepEqual(listed, { reason: 'error', error: 'list HTTP 503', status: 503, reaped: [] })
  assert.equal(observed.length, 1)
})
