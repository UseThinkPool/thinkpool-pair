import test from 'node:test'
import assert from 'node:assert/strict'
import { authedClient, refreshAccountSession, scheduleTokenRefresh } from './account.mjs'
import { crossRotationLock } from './rotation-lock.mjs'

const jwt = exp => ['eyJhbGciOiJIUzI1NiJ9', Buffer.from(JSON.stringify({ exp, sub: 'synthetic-person' })).toString('base64url'), 'c2ln'].join('.')

function harness(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const session = token => ({ access_token: jwt(Math.floor(Date.now() / 1000) + 3600), refresh_token: token, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: 'synthetic-person' } })
  let disk = session('synthetic-original'), locked = false, failSave = false
  const rotations = [], rpcTokens = []
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const target = new URL(url)
    assert.equal(target.hostname, 'auth.example.test', 'tests must never contact production')
    let body
    if (target.pathname.endsWith('/token')) {
      rotations.push({ token: JSON.parse(options.body).refresh_token, locked })
      body = { ...session(`next-${rotations.length}`), expires_in: 3600, token_type: 'bearer' }
    } else if (target.pathname.endsWith('/user')) body = { id: 'synthetic-person' }
    else {
      rpcTokens.push(new Headers(options.headers).get('authorization'))
      body = true
    }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
  const deps = {
    load: () => disk,
    save: s => { if (failSave) throw new Error('synthetic disk full'); disk = s },
    acquire: () => { if (locked) return false; locked = true; return true },
    release: () => { locked = false },
    wait: () => new Promise(resolve => setTimeout(resolve, 1)),
  }
  return { deps, rotations, rpcTokens, get disk() { return disk }, replace: s => { disk = s }, failWrites: v => { failSave = v } }
}

async function connect(t, h) {
  const result = await authedClient('https://auth.example.test', 'synthetic-anon', {
    ...h.deps, crossLockFor: sb => crossRotationLock(sb, 'synthetic-holder'),
  })
  assert.ok(result?.session)
  t.after(() => result.sb.removeAllChannels())
  return result
}

test('expired RPCs and Realtime callbacks cannot rotate account credentials', async t => {
  const h = harness(t), account = await connect(t, h)
  assert.equal(h.rotations.length, 0, 'startup adopts a valid saved login')
  t.mock.timers.tick(3_601_000)
  await Promise.all([
    account.sb.rpc('claim_bridge'), account.sb.rpc('report_bridge_account_auth_state'),
    account.sb.realtime.setAuth(), account.sb.realtime.accessToken(),
  ])
  assert.equal(h.rotations.length, 0, 'ordinary traffic must not call the token endpoint, even after expiry')
  assert.equal(h.disk.refresh_token, 'synthetic-original')
})

test('lease, scheduled renewal, REST and Realtime share the persisted rotation', async t => {
  const h = harness(t), account = await connect(t, h)
  t.mock.timers.tick(3_601_000)
  const timer = scheduleTokenRefresh({
    ...account, crossLock: crossRotationLock(account.sb, 'synthetic-holder'),
    refresh: (client, token, deps) => refreshAccountSession(client, token, { ...h.deps, ...deps }),
    onRefreshed: () => account.sb.rpc('report_bridge_account_auth_state'),
  })
  t.after(() => timer.cancel())
  await timer._tick()
  await account.sb.rpc('claim_bridge')
  await account.sb.realtime.setAuth()
  assert.deepEqual(h.rotations, [{ token: 'synthetic-original', locked: true }])
  assert.equal(h.disk.refresh_token, 'next-1')
  assert.equal(h.rpcTokens.at(-1), `Bearer ${h.disk.access_token}`)
  assert.equal(account.sb.realtime.accessTokenValue, h.disk.access_token)
  assert.equal(await account.sb.realtime.accessToken(), h.disk.access_token)
})

test('failed persistence and expired ordinary traffic cannot cause another rotation before save recovery', async t => {
  const h = harness(t), account = await connect(t, h)
  const timer = scheduleTokenRefresh({ ...account,
    refresh: (client, token) => refreshAccountSession(client, token, h.deps),
  })
  t.after(() => timer.cancel())
  h.failWrites(true)
  await timer._tick()
  t.mock.timers.tick(3_601_000)
  await account.sb.rpc('claim_bridge')
  await account.sb.realtime.setAuth()
  await timer._tick()
  assert.equal(h.rotations.length, 1)
  assert.equal(h.disk.refresh_token, 'synthetic-original')
  h.failWrites(false)
  await timer._tick()
  assert.equal(h.rotations.length, 1)
  assert.equal(h.disk.refresh_token, 'next-1')
  await timer._tick()
  assert.deepEqual(h.rotations.map(x => x.token), ['synthetic-original', 'next-1'])
  assert.ok(h.rotations.every(x => x.locked))
})

test('another client and restart adopt the saved rotation without using a stale in-memory token', async t => {
  const h = harness(t), first = await connect(t, h), second = await connect(t, h)
  const timers = [first, second].map(account => scheduleTokenRefresh({ ...account,
    refresh: (client, token) => refreshAccountSession(client, token, h.deps),
  }))
  t.after(() => timers.forEach(timer => timer.cancel()))
  await Promise.all(timers.map(timer => timer._tick()))
  assert.equal(h.rotations.length, 1)
  const restarted = await connect(t, h)
  await restarted.sb.rpc('claim_bridge')
  assert.equal(h.rotations.length, 1)
  assert.equal(h.rpcTokens.at(-1), `Bearer ${h.disk.access_token}`)
})
