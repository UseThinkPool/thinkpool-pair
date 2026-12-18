import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { acquireRefreshLock, refreshAccountSession } from './account.mjs'

const jwt = exp => ['eyJhbGciOiJIUzI1NiJ9', Buffer.from(JSON.stringify({ exp, sub: 'person' })).toString('base64url'), 'c2ln'].join('.')

test('expired sibling token rotates through the lock and persists, using the real SDK', async () => {
  const now = Math.floor(Date.now() / 1000)
  let disk = { access_token: jwt(now - 60), refresh_token: 'sibling', expires_at: now - 60 }
  let locked = false, calls = 0, rotatedWhileLocked = false
  const sb = createClient('https://auth.example.test', 'anon', {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: async url => {
      assert.match(String(url), /\/token\?grant_type=refresh_token/)
      calls++; rotatedWhileLocked = locked
      return new Response(JSON.stringify({ access_token: jwt(now + 3600), refresh_token: 'rotated', expires_in: 3600, token_type: 'bearer', user: { id: 'person' } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    } },
  })
  const result = await refreshAccountSession(sb, 'old-in-memory', {
    load: () => disk, save: s => { disk = s },
    acquire: () => { locked = true; return true }, release: () => { locked = false },
  })
  assert.equal(calls, 1)
  assert.equal(rotatedWhileLocked, true, 'setSession must never rotate an expired sibling outside the lock')
  assert.equal(disk.refresh_token, 'rotated')
  assert.equal(result.session.refresh_token, 'rotated')
})

test('slow live lock holder is never evicted just because 30 seconds passed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-persistence-'))
  const lock = path.join(dir, 'refresh.lock')
  try {
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() - 120_000 }))
    assert.equal(acquireRefreshLock(lock), false)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('missing saved login cannot be resurrected by an in-memory refresh token', async () => {
  let calls = 0
  const result = await refreshAccountSession({ auth: { refreshSession: async () => { calls++; return {} } } }, 'disconnected', {
    load: () => null, acquire: () => true, release() {},
  })
  assert.equal(calls, 0)
  assert.equal(result, null)
})


test('a new login during a rejected old refresh wins and is adopted on retry', async () => {
  let disk = { refresh_token: 'old' }
  const fresh = { refresh_token: 'new-login', access_token: jwt(Math.floor(Date.now() / 1000) + 3600), expires_at: Math.floor(Date.now() / 1000) + 3600 }
  const sb = { auth: {
    refreshSession: async () => { disk = fresh; return { error: { code: 'session_not_found' } } },
    setSession: async () => ({ data: { session: fresh } }),
  } }
  const deps = { load: () => disk, acquire: () => true, release() {}, save() { assert.fail('must not overwrite new login') } }
  assert.equal(await refreshAccountSession(sb, 'old', deps), null)
  const result = await refreshAccountSession(sb, 'old', deps)
  assert.equal(result.session.refresh_token, 'new-login')
  assert.equal(result.error, undefined)
})

test('disconnect during refresh does not restore the credentials', async () => {
  let disk = { refresh_token: 'old' }
  const result = await refreshAccountSession({ auth: {
    refreshSession: async () => { disk = null; return { data: { session: { refresh_token: 'rotated' } } } },
  } }, 'old', { load: () => disk, acquire: () => true, release() {}, save() { assert.fail('must not resurrect disconnected login') } })
  assert.equal(result, null)
})
