import test from 'node:test'
import assert from 'node:assert/strict'
import { createClient } from '@supabase/supabase-js'
import http from 'node:http'
import { createRoomSupabaseClient, reconnectableWebSocket, recycleRealtime } from './realtime-auth.mjs'

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

test('heartbeat keeps the current rotating owner token', async () => {
  const anonKey = 'anon-key'
  let ownerToken = 'owner-token-a'
  const client = createRoomSupabaseClient(createClient, {
    supabaseUrl: 'https://example.supabase.co',
    anonKey,
    getAccessToken: () => ownerToken,
  })

  await client.realtime.setAuth(ownerToken)
  assert.equal(client.realtime.accessTokenValue, ownerToken)
  assert.equal(client.realtime._isManualToken(), false, 'room auth must stay callback-driven')

  client.realtime.heartbeatCallback('sent')
  await tick()
  assert.equal(client.realtime.accessTokenValue, ownerToken)

  ownerToken = 'owner-token-b'
  client.realtime.heartbeatCallback('sent')
  await tick()
  assert.equal(client.realtime.accessTokenValue, ownerToken)
  assert.equal(client.realtime._isManualToken(), false)

  await client.realtime.setAuth()
  assert.equal(client.realtime.accessTokenValue, ownerToken)
})

test('heartbeat falls back to the anon key without an owner token', async () => {
  const client = createRoomSupabaseClient(createClient, {
    supabaseUrl: 'https://example.supabase.co',
    anonKey: 'anon-key',
    getAccessToken: () => null,
  })

  client.realtime.heartbeatCallback('sent')
  await tick()
  assert.equal(client.realtime.accessTokenValue, 'anon-key')
})

// Server restarts (2026-12-30). A 502 stands in for a refused port: both end the handshake
// with `error` and, on Node 22, without `close`.
async function rejectingServer () {
  const sockets = new Set()
  let attempts = 0
  const server = http.createServer((_req, res) => res.end())
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); s.on('error', () => {}) })
  server.on('upgrade', (_req, socket) => { attempts++; socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n') })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `127.0.0.1:${server.address().port}`,
    attempts: () => attempts,
    close: () => { for (const s of sockets) s.destroy(); return new Promise((resolve) => server.close(resolve)) },
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('a refused connection reports one close and stops looking like it is connecting', async () => {
  const server = await rejectingServer()
  try {
    const Socket = reconnectableWebSocket()
    const seen = []
    const ws = new Socket(`ws://${server.url}`)
    ws.onerror = () => seen.push('error')
    ws.onclose = (event) => seen.push(`close ${event.code} ${ws.readyState}`)
    await sleep(500)
    assert.deepEqual(seen, ['error', 'close 1006 3'])
  } finally { await server.close() }
  assert.equal(reconnectableWebSocket(null), undefined, 'no built-in WebSocket: leave the client default alone')
})

test('the bridge client keeps retrying while the server refuses connections', async () => {
  const server = await rejectingServer()
  const client = createRoomSupabaseClient(createClient, {
    supabaseUrl: `http://${server.url}`, anonKey: 'anon-key', getAccessToken: () => null,
  })
  try {
    client.channel('room').subscribe(() => {})
    await sleep(4500)
    assert.ok(server.attempts() >= 2, `retried ${server.attempts()}x`)
    const before = server.attempts()
    await recycleRealtime(client)
    await sleep(500)
    assert.ok(server.attempts() > before, 'a recycle opens a new socket')
  } finally { await client.realtime.disconnect(); await server.close() }
})

test('a recycle connects only after the old socket finished closing, and never hangs on it', async () => {
  const order = []
  await recycleRealtime({ realtime: {
    disconnect: async () => { order.push('disconnect'); await sleep(20); order.push('closed') },
    connect: () => order.push('connect'),
  } })
  assert.deepEqual(order, ['disconnect', 'closed', 'connect'])
  let connected = false
  await recycleRealtime({ realtime: { disconnect: () => new Promise(() => {}), connect: () => { connected = true } } }, { timeoutMs: 20 })
  assert.equal(connected, true)
  await recycleRealtime(null)
})
