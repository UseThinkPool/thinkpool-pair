// Room JHVJ2RYX, 2026-12-22: Bring to main on a lane restored without native
// resume sent the bare handoff prompt to a blank runtime. The recap followed as
// a second turn, so main received "No side task was completed".
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as L from './side-lane.mjs'
import { dispatchPendingRecap } from './interrupted-resume.mjs'
import { buildRecapFromLog } from './recap.mjs'

const source = readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
const from = source.indexOf('function syncStructuredTurn(')
const to = source.indexOf('function mainLaneBusyForSideContexts(')
assert.ok(from > 0 && to > from, 'dispatcher source region')
const env = {
  ...L, readLaneWorkGit: () => null, announce() {}, bcast() {},
  pushLog: (target, event) => target.log.push(event),
}
const { dispatchStructuredTurn } = new Function(...Object.keys(env), `${source.slice(from, to)}\nreturn { dispatchStructuredTurn }`)(...Object.values(env))

function lane({ accept = true, ...extra } = {}) {
  const sent = []
  const entry = {
    id: 'side', log: [], pendingRecap: null, pendingCheckpoint: null, profileHinted: true, flushed: 0,
    flush() { this.flushed += 1 },
    ...extra,
  }
  entry.session = {
    turnActive: false,
    sendTurn(text) {
      sent.push(text)
      if (accept) entry.session.turnActive = true
      return accept
    },
  }
  return { entry, sent }
}

const recap = buildRecapFromLog([
  { kind: 'you', text: 'herdr vs thinkpool?' },
  { kind: 'assistant', blocks: [{ type: 'text', text: 'Herdr is for one developer.' }] },
], 20_000, { reason: 'restore' })

test('Bring to main on a rebuilt lane sends its history and the handoff prompt in one turn', () => {
  const { entry, sent } = lane({ pendingRecap: recap })
  assert.equal(dispatchStructuredTurn(entry, L.SIDE_HANDOFF_PROMPT).accepted, true)
  // The runtime's init event fires after the turn started; it must find nothing to send.
  assert.equal(dispatchPendingRecap(entry), false)
  assert.equal(sent.length, 1, 'the recap never follows as a second turn')
  assert.match(sent[0], /Herdr is for one developer\./)
  assert.ok(sent[0].indexOf('CURRENT PERSON REQUEST', sent[0].indexOf('--- end recap ---')) > 0, 'the handoff prompt is marked as the active request')
  assert.ok(sent[0].endsWith(L.SIDE_HANDOFF_PROMPT))
  assert.equal(entry.profileHinted, false)
  assert.ok(entry.flushed > 0, 'the consumed recap is persisted')
})

test('a pending checkpoint rides the same turn', () => {
  const { entry, sent } = lane({ pendingRecap: recap, pendingCheckpoint: 'CHECKPOINT BODY' })
  dispatchStructuredTurn(entry, 'task')
  assert.match(sent[0], /CHECKPOINT BODY/)
  assert.equal(entry.pendingCheckpoint, null)
})

test('a refused turn keeps the history for the retry', () => {
  const { entry } = lane({ accept: false, pendingRecap: recap, pendingCheckpoint: 'CHECKPOINT BODY' })
  assert.equal(dispatchStructuredTurn(entry, L.SIDE_HANDOFF_PROMPT).accepted, false)
  assert.equal(entry.pendingRecap, recap)
  assert.equal(entry.pendingCheckpoint, 'CHECKPOINT BODY')
  assert.equal(entry.profileHinted, true)
})

test('a lane with live context gets the prompt unchanged', () => {
  const { entry, sent } = lane()
  dispatchStructuredTurn(entry, L.SIDE_HANDOFF_PROMPT)
  assert.deepEqual(sent, [L.SIDE_HANDOFF_PROMPT])
})

test('a slash command stays bare and leaves the history pending', () => {
  const { entry, sent } = lane({ pendingRecap: recap })
  dispatchStructuredTurn(entry, '/compact')
  assert.deepEqual(sent, ['/compact'])
  assert.equal(entry.pendingRecap, recap)
})
