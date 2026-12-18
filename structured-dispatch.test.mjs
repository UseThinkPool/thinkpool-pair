import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const bridge = readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')

const between = (start, end) => {
  const from = bridge.indexOf(start)
  const to = bridge.indexOf(end, from + start.length)
  assert.ok(from >= 0 && to > from, `missing source region ${start} → ${end}`)
  return bridge.slice(from, to)
}

test('structured session startup binds the persisted Dispatch role', () => {
  const signature = between('function openStructured({', '}) {\n  if (sessions.has(id)) return')
  assert.match(signature, /(?:^|, )flowRole(?:,|$)/,
    'openStructured must destructure flowRole before validating and restoring structured sessions')
})

test('bridge-authored turns atomically claim, stamp, reject and announce lifecycle', () => {
  const helper = between('function dispatchStructuredTurn(', 'function dispatchPendingSideContexts(')
  const syncAt = helper.indexOf('syncStructuredTurn(entry)')
  const causeAt = helper.indexOf('if (trustedTurnCause) entry._turnCause = trustedTurnCause')
  const sendAt = helper.indexOf('entry.session.sendTurn(text, sessionOptions)')
  const beginAt = helper.indexOf('beginStructuredTurn(entry)')
  const echoAt = helper.indexOf('pushLog(entry, visibleEvent)')
  const rejectAt = helper.indexOf("const failed = { kind: 'error'")
  const announceAt = helper.indexOf('announce()')

  assert.ok(syncAt >= 0 && causeAt > syncAt && sendAt > causeAt && beginAt > sendAt && echoAt > beginAt,
    'the runtime edge must become a stamped bridge turn before its visible task is published')
  assert.ok(rejectAt > echoAt && announceAt > rejectAt,
    'a refused injection must publish a terminal error boundary before the roster announce')
})

test('cross-terminal and cross-room injections use the lifecycle-safe dispatcher', () => {
  const crossRoom = between('async function receiveCrossRoomPost(', '// A room can be legitimately live')
  const crossTerminal = between("'post_to_terminal',", '// MAIN CONDUCTOR')

  assert.match(crossRoom, /dispatchStructuredTurn\(te, msg, \{\s*visibleEvent: evt,/)
  assert.doesNotMatch(crossRoom, /te\.session\.sendTurn\(/)
  assert.match(crossTerminal, /dispatchStructuredTurn\(te, msg, \{\s*visibleEvent: evt,/)
  assert.doesNotMatch(crossTerminal, /te\.session\.sendTurn\(/)
})

test('every bridge-created agent starts its initial task through the same dispatcher', () => {
  const main = between('// MAIN CONDUCTOR', '// Tier C+ — SPAWN')
  const worker = between('// Tier C+ — SPAWN', '// Tier C+ — CLOSE a lane')
  const side = between(".on('broadcast', { event: 'term-open' }", ".on('broadcast', { event: 'term-close' }")

  assert.match(main, /dispatchStructuredTurn\(conductor, msg, \{/)
  assert.match(worker, /dispatchStructuredTurn\(ne, msg, \{/)
  assert.match(side, /dispatchStructuredTurn\(child, prompt, \{/)
  // Dispatch/Flow was removed 2026-12-16 (step 2c): the flow-start/flow-dispatch/flow-assemble
  // handlers and the Flow Realtime topic are gone, so the only bridge-created agents are main,
  // worker, and side. Each must still start its initial task through the shared dispatcher.
  assert.doesNotMatch(bridge, /event: 'flow-start'/)
  assert.doesNotMatch(bridge, /event: 'flow-dispatch'/)
  for (const source of [main, worker, side]) {
    assert.doesNotMatch(source, /\.session\.sendTurn\(/)
  }
})
