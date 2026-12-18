import test from 'node:test'
import assert from 'node:assert/strict'
import { laneStatusOf, formatPeek, formatRoomNow, isSelfAlias } from './cross-terminal.mjs'
import { projectLaneLifecycle } from './lane-lifecycle.mjs'
import { turnInFlight } from './update-gate.mjs'

test('recoverable restart notices preserve a completed lane across every status consumer', () => {
  const log = [{ kind: 'result', subtype: 'success' }, ...[1, 2].map(i => ({ kind: 'error', recoverable: true, commandCid: `c${i}`, message: 'retained uncertain input' }))]
  assert.equal(projectLaneLifecycle({ events: log }).state, 'Done')
  assert.equal(laneStatusOf({ log }).lifecycle.state, 'Done')
  assert.equal(laneStatusOf({ log }).statusFlag, null)
  assert.equal(projectLaneLifecycle({ events: [...log, { kind: 'error', message: 'fatal runtime exit' }] }).state, 'Failed')
  assert.equal(laneStatusOf({ log: [...log, { kind: 'error', message: 'fatal runtime exit' }] }).lifecycle.state, 'Failed')
})

test('self lookup resolves exact identity even with no siblings, while ordinal guesses remain unsafe', () => {
  const selfId = 'e7122593-a798-4e4b-a00b-9550a15488d9'
  const sessions = new Map([[selfId, { log: [{ kind: 'result', subtype: 'success' }] }]])
  const names = { [selfId]: 'Terminal 16' }
  for (const terminal of [selfId, 'e7122593', 'Terminal 16']) {
    assert.match(formatPeek({ selfId, sessions, names, terminal }), /current terminal/i)
  }
  assert.match(formatPeek({ selfId, sessions, names, terminal: 'Terminal 2' }), /No terminal matches/)
  assert.match(formatRoomNow({ selfId, sessions, names }), /Current terminal:.*e7122593/)
})

test('"self" reads the calling lane without knowing its ref, and never resolves without a caller', () => {
  // Max 2026-12-14, 3ae6303c: a restored lane woke blank, was asked to read its own
  // history, and had no handle for itself because no prompt tells a lane its ref.
  const selfId = '3ae6303c-9e3e-4161-bcca-1bfe26219e74'
  const sibling = 'aaaaaaaa-0000-4000-8000-000000000000'
  const sessions = new Map([
    [selfId, { log: [{ kind: 'you', text: 'Dancers curved greatsword, good for Lies of P?' }, { kind: 'result', subtype: 'success' }] }],
    [sibling, { log: [{ kind: 'you', text: 'unrelated sibling work' }] }],
  ])
  const names = { [selfId]: 'PlayStation 4 Games', [sibling]: 'Other' }
  for (const terminal of ['self', 'SELF', ' me ']) {
    const out = formatPeek({ selfId, sessions, names, terminal })
    assert.match(out, /3ae6303c · "PlayStation 4 Games" \(current terminal\)/)
    assert.match(out, /Lies of P/)
    assert.doesNotMatch(out, /unrelated sibling work/)
  }
  assert.match(formatPeek({ selfId: null, sessions, names, terminal: 'self' }), /No terminal matches/, 'cross-room/pair peeks have no caller lane')
  assert.equal(isSelfAlias('myself'), false)
  assert.equal(isSelfAlias('selfie'), false)
})

test('restart respects the bridge completion receipt while protecting new turns and decisions', () => {
  const entry = { session: { turnActive: true }, _busyAnn: false, _turnRev: 7, _settledTurnRev: 7 }
  const sessions = new Map([['lane', entry]])
  assert.equal(turnInFlight(sessions), false, 'finished runtime getter cannot hold an idle bridge indefinitely')
  entry._turnRev++
  assert.equal(turnInFlight(sessions), true, 'old completion is not authority for a new turn')
  entry._turnRev--
  entry.pending = new Map([['decision', {}]])
  assert.equal(turnInFlight(sessions), true)
  entry.pending.clear()
  entry._initialDispatchPending = true
  assert.equal(turnInFlight(sessions), true)
})
