import test from 'node:test'
import assert from 'node:assert/strict'
import { createClient } from '@supabase/supabase-js'
import { createRoomSupabaseClient } from './realtime-auth.mjs'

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
