import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { boundStructuredEvent } from './event-bounds.mjs'

const bridge = readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
const account = readFileSync(new URL('./account.mjs', import.meta.url), 'utf8')

test('cross-session posts carry the source terminal name into the durable target event', () => {
  assert.match(bridge, /crossRoomRequest\('pair-post-req',[^\n]+fromTerminalName: termNames\[id\]/)
  assert.match(bridge, /receiveCrossRoomPost\(\{ fromRoom, fromHost, fromTerminalName, text, terminal \}\)/)
  assert.match(bridge, /relaySourceName: String\(fromTerminalName \|\| ''\)/)
})

test('local and pair-bus supervisors preserve cross-session terminal provenance', () => {
  assert.match(account, /pair-post-local[^\n]+fromTerminalName: payload\.fromTerminalName/)
  assert.match(account, /pair-post-local[^\n]+fromTerminalName: m\.fromTerminalName/)
  assert.match(account, /busPost\(target, m\.terminal, m\.text, room, m\.fromTerminalName\)/)
})

test('account supervisor distinguishes authorized rooms from live pair-bus reachability', () => {
  assert.match(account, /createPairBusBroker\(\{ channels: pairChannels, randomId: randomUUID \}\)/)
  assert.match(account, /entry\.status = pairBusStatusFromRealtime\(status\)/)
  assert.match(account, /sb\.rpc\('list_pair_rooms', \{ p_code: sourceRoom \}\)/)
  assert.match(account, /mergePairRoomRoster\(\{ authorized, replies/)
  assert.match(account, /host bridge is offline — no recipient approval card can be raised yet/)
  assert.match(account, /if \(!authorized\.verified\) return reply\(\{ error: `Room \$\{target\}'s pair authorization could not be verified/)
  assert.match(account, /if \(!pairReachable\(room\)\) return cloudReply\(target, authorized\)/)
  assert.match(account, /if \(!live\.some\([\s\S]{0,120}return cloudReply\(target, authorized\)/)
  assert.match(account, /if \(!res\) return cloudReply\(target, authorized\)/)
  assert.match(bridge, /crossRoomRequest\('pair-peek-req',[\s\S]{0,220}CROSSROOM_BUS\.busTimeoutMs \+ 2_000/)
})

test('standalone owner room bridges answer the private pair bus directly', () => {
  assert.match(bridge, /startStandalonePairResponder/)
  assert.match(bridge, /config: \{ private: true, broadcast: \{ self: false \} \}/)
  assert.match(bridge, /peer-list-req[\s\S]{0,220}responder\.list/)
  assert.match(bridge, /peer-peek-req[\s\S]{0,220}responder\.peek/)
  assert.match(bridge, /peer-post-req[\s\S]{0,260}responder\.post/)
  assert.match(bridge, /receivePost: \(payload\) => receiveCrossRoomPost\(payload\)/)
  assert.match(bridge, /if \(IS_ACCOUNT_CHILD[^\n]+return/)
})

test('oversized relay events retain their sender identity after broadcast bounding', () => {
  const bounded = boundStructuredEvent({
    kind: 'you',
    by: 'room 7YX5AIYB',
    crosspost: true,
    relaySourceName: 'Product Hunt Launch Kit',
    text: 'x'.repeat(200_000),
  }, 2_000)
  assert.equal(bounded.by, 'room 7YX5AIYB')
  assert.equal(bounded.crosspost, true)
  assert.equal(bounded.relaySourceName, 'Product Hunt Launch Kit')
})
