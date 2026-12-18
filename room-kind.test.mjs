import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRoomKindCache, fetchRoomKind, isAssistantRoom } from './room-kind.mjs'

test('the room kind decides once known; the profile list is only the fallback', () => {
  assert.equal(isAssistantRoom('assistant', false), true)
  assert.equal(isAssistantRoom('coding', true), false, 'a coding room never turns personal from a stale profile list')
  assert.equal(isAssistantRoom(null, true), true)
  assert.equal(isAssistantRoom(null, false), false)
  assert.equal(isAssistantRoom(undefined, undefined), false)
})

test('fetchRoomKind reads code_sessions.kind with the bridge token and rejects anything else', async () => {
  let seen
  const ok = (body) => async (url, init) => { seen = { url, init }; return { ok: true, json: async () => body } }
  assert.equal(await fetchRoomKind({ supabaseUrl: 'https://db', anonKey: 'anon', token: 't', room: 'U63X1CAA', fetchImpl: ok([{ kind: 'assistant' }]) }), 'assistant')
  assert.equal(seen.url, 'https://db/rest/v1/code_sessions?select=kind&code=eq.U63X1CAA')
  assert.equal(seen.init.headers.Authorization, 'Bearer t')
  assert.equal(await fetchRoomKind({ supabaseUrl: 'https://db', anonKey: 'a', room: 'R', fetchImpl: ok([]) }), null)
  assert.equal(await fetchRoomKind({ supabaseUrl: 'https://db', anonKey: 'a', room: 'R', fetchImpl: ok([{ kind: 'weird' }]) }), null)
  assert.equal(await fetchRoomKind({ supabaseUrl: 'https://db', anonKey: 'a', room: 'R', fetchImpl: async () => ({ ok: false, status: 400 }) }), null, 'missing column before the migration reads as unknown')
})

test('the cache loads once, stays fixed once known, and retries an unknown kind only after the window', async () => {
  let t = 0
  let loads = 0
  let answer = null
  const cache = createRoomKindCache({ load: async () => { loads += 1; return answer }, retryMs: 1000, now: () => t })
  assert.equal(cache.peek(), null)
  assert.equal(await cache.get(), null)
  assert.equal(loads, 1, 'peek and get share one in-flight load')
  answer = 'assistant'
  assert.equal(await cache.get(), null, 'no reload inside the retry window')
  assert.equal(loads, 1)
  t = 1000
  assert.equal(await cache.get(), 'assistant')
  answer = 'coding'
  t = 50_000
  assert.equal(await cache.get(), 'assistant', 'kind never changes once known')
  assert.equal(loads, 2)
  const failing = createRoomKindCache({ load: async () => { throw new Error('down') }, retryMs: 1000, now: () => 0 })
  assert.equal(await failing.get(), null)
})
