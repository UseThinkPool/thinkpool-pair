import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { LANE_STATUS, laneBusyOf, laneStatusOf, settleLaneBusy, settleLaneControl, siblingsOf, formatPeek, formatRoomNow } from './cross-terminal.mjs'

const NOW = 1_000_000
const active = (turnActive) => ({ turnActive })

test('laneStatusOf preserves raw busy/idle metadata and adds the canonical lifecycle', () => {
  assert.deepEqual(laneStatusOf({ session: active(false), lastActionAt: NOW - 4_000 }, NOW), {
    busy: false,
    lastActionAt: NOW - 4_000,
    lastActionAgeMs: 4_000,
    statusFlag: null,
    statusReason: null,
    lifecycle: {
      state: 'Blocked', reason: 'needs_input', phase: null,
      freshness: 'current', transport: 'online', rawStatus: 'idle', verified: false,
    },
  })
  assert.equal(laneStatusOf({ session: active(true), lastActionAt: NOW - 8_000 }, NOW).busy, true)
})

test('the bridge turn latch wins over a stale runtime getter until the next turn edge', () => {
  const finished = { _busyAnn: true, session: active(true) }
  assert.equal(settleLaneBusy(finished), true)
  assert.equal(finished._busyAnn, false)
  assert.equal(laneBusyOf(finished), false)
  assert.equal(laneStatusOf(finished, NOW).busy, false)
  assert.equal(settleLaneBusy(finished), false, 'settling an already-idle lane is not a new roster edge')

  assert.equal(laneBusyOf({ _busyAnn: true, session: active(false) }), true)
  assert.equal(laneBusyOf({ busy: false, _busyAnn: true, session: active(true) }), false)
})

test('silent mid-turn lane becomes STUCK at the watchdog threshold, except compaction', () => {
  const entry = { session: active(true), lastActionAt: NOW - LANE_STATUS.stuckAfterMs }
  assert.equal(laneStatusOf(entry, NOW).statusFlag, 'STUCK')
  assert.equal(laneStatusOf({ ...entry, compacting: true }, NOW).statusFlag, null)
  assert.equal(laneStatusOf({ ...entry, stalled: true, compacting: true }, NOW).statusFlag, 'STUCK')
})

const openTool = (name = 'Bash') => ({ kind: 'assistant', blocks: [{ type: 'tool_use', id: 't1', name, input: {} }] })

test('a runtime heartbeat keeps a quiet lane Working and leaves the visible action age alone', () => {
  const entry = { _busyAnn: true, lastActionAt: NOW - 554_000, log: [openTool()], session: { turnActive: true, lastLivenessAt: NOW - 30_000 } }
  const status = laneStatusOf(entry, NOW)
  assert.equal(status.statusFlag, null)
  assert.equal(status.lifecycle.state, 'Working')
  assert.equal(status.lastActionAgeMs, 554_000)

  const silent = { ...entry, session: { turnActive: true, lastLivenessAt: NOW - LANE_STATUS.toolStuckAfterMs } }
  assert.equal(laneStatusOf(silent, NOW).lifecycle.reason, 'stalled', 'lost heartbeats are still reported')
  const waiting = { ...entry, pending: new Map([['ask', { payload: { risk: 'ask' } }]]) }
  assert.equal(laneStatusOf(waiting, NOW).lifecycle.reason, 'needs_input', 'a heartbeat never hides a question')
})

test('an unfinished tool may be silent until the force-stop mark on runtimes without heartbeats', () => {
  const lane = (quiet, log) => laneStatusOf({ session: active(true), lastActionAt: NOW - quiet, log }, NOW).statusFlag
  assert.equal(lane(120_000, [openTool()]), null)
  assert.equal(lane(LANE_STATUS.toolStuckAfterMs, [openTool()]), 'STUCK')
  assert.equal(lane(120_000, [openTool(), { kind: 'tool_result', toolUseId: 't1' }]), 'STUCK', 'a finished tool no longer explains silence')
  assert.equal(lane(120_000, [openTool('TodoWrite')]), 'STUCK', 'a plan update never gets a result')
})

test('pending human input and repeated failures become BLOCKED', () => {
  const pending = new Map([['card', {}]])
  assert.deepEqual(
    { flag: laneStatusOf({ session: active(true), pending }, NOW).statusFlag, reason: laneStatusOf({ session: active(true), pending }, NOW).statusReason },
    { flag: 'BLOCKED', reason: 'waiting for input' },
  )

  // A pending profile offer is optional: on its own it never marks the lane
  // BLOCKED/waiting for input; a real permission card beside it still does.
  const offer = { payload: { profileOffer: { id: 'offer-1' } } }
  assert.equal(laneStatusOf({ session: active(false), pending: new Map([['offer', offer]]) }, NOW).statusFlag, null)
  assert.equal(laneStatusOf({ session: active(false), pending: new Map([['offer', offer], ['tool', { payload: { risk: 'medium', toolName: 'Bash' } }]]) }, NOW).statusReason, 'waiting for input')

  const errors = [
    { kind: 'you', ts: NOW - 8_000 },
    { kind: 'tool_result', isError: true, ts: NOW - 6_000 },
    { kind: 'assistant', ts: NOW - 4_000 },
    { kind: 'error', message: 'network unavailable', ts: NOW - 2_000 },
  ]
  assert.equal(laneStatusOf({ session: active(false), log: errors }, NOW).statusFlag, 'BLOCKED')
  assert.equal(laneStatusOf({ session: active(false), log: errors }, NOW).lifecycle.state, 'Failed')
  assert.equal(laneStatusOf({ session: active(false), log: [...errors, { kind: 'result', subtype: 'success', ts: NOW - 1_000 }] }, NOW).statusFlag, null)
  assert.equal(laneStatusOf({ session: active(false), log: [{ kind: 'result', subtype: 'success', ts: NOW - 1_000 }] }, NOW).lifecycle.state, 'Done')
})

test('only request_user_input and AskUserQuestion gates project needs_input', () => {
  const ask = new Map([['question', { payload: { risk: 'ask', questions: [{ id: 'language', question: 'Choose a language' }] } }]])
  const permission = new Map([['tool', { payload: { risk: 'high', toolName: 'Bash' } }]])
  assert.equal(laneStatusOf({ session: active(true), pending: ask }, NOW).lifecycle.reason, 'needs_input')
  assert.equal(laneStatusOf({ session: active(true), pending: permission }, NOW).lifecycle.reason, 'needs_decision')
})

test('siblingsOf preserves status and the no-arg roster names the stuck lane in one line', () => {
  const sessions = new Map([
    ['self', { session: active(true), lastActionAt: NOW }],
    ['stuck123456', { cmd: 'claude', session: active(true), lastActionAt: NOW - 120_000, log: [{ kind: 'assistant', ts: NOW - 120_000, blocks: [{ type: 'text', text: 'retrying fetch' }] }] }],
  ])
  const [lane] = siblingsOf({ selfId: 'self', sessions, terms: new Map(), now: NOW })
  assert.equal(lane.busy, true)
  assert.equal(lane.lastActionAgeMs, 120_000)
  assert.equal(lane.statusFlag, 'STUCK')

  const roster = formatPeek({ selfId: 'self', sessions, terms: new Map(), now: NOW })
  assert.match(roster, /stuck123 · agent · claude · Blocked \(stalled\) · 2m ago — assistant: retrying fetch/)
  assert.doesNotMatch(roster, /\b(?:idle|STUCK)\b/)
  const roomNow = formatRoomNow({ selfId: 'self', sessions, terms: new Map(), now: NOW })
  assert.match(roomNow, /Blocked \(stalled\) · 2m ago/)
})

test('announce projects the shared classifier instead of rebuilding status', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const source = readFileSync(join(here, 'bridge.mjs'), 'utf8')
  assert.match(source, /\.\.\.laneStatusOf\(s\)/)
  assert.match(source, /turnStartedAt:\s*s\._turnStart/, 'structured roster carries the stable active-turn clock anchor')
  assert.match(source, /settledTurnRev:\s*Number\(s\._settledTurnRev\)/, 'structured roster carries explicit result-boundary proof')
  assert.match(source, /turnSettledAt:\s*Number\(s\._turnSettledAt\)/, 'structured roster carries the result-boundary clock')
  assert.match(source, /\.\.\.laneStatusOf\(t\)/)
  assert.match(source, /entry\.lastActionAt = evt\.ts/)
  // An app opened during /compact learns it from the roster, on Claude and Codex.
  assert.match(source, /compactingAt: s\.compactingAt/)
  assert.match(source, /s\.compactingAt = Date\.now\(\)[\s\S]{0,1400}beginStructuredTurn\(s\)\s*s\._compactTurnRev = s\._turnRev\s*announce\(\)/)
  assert.match(source, /entry\.compactingAt = Date\.now\(\)[\s\S]{0,400}compactContext/)
  assert.equal(source.match(/\.compactingAt = null/g)?.length, 4, 'every way out of compacting clears it')
  assert.match(source, /terminalBoundary\s*\?\s*settleLaneBusy\(entry\)/)
  assert.match(source, /if \(terminalBoundary\) \{[\s\S]{0,240}entry\._settledTurnRev = Number\(evt\.turnRev\)/)
})

test('a structured control closes its borrowed busy edge with settlement proof', () => {
  const entry = { _busyAnn: true, _turnRev: 7, _turnStart: NOW - 4_000 }
  assert.equal(settleLaneControl(entry, NOW), true)
  assert.equal(entry._busyAnn, false)
  assert.equal(entry._settledTurnRev, 7)
  assert.equal(entry._turnSettledAt, NOW)
  assert.equal(entry._turnStart, null)
  assert.equal(settleLaneControl(entry, NOW + 1), false, 'duplicate close is idempotent')
  assert.equal(settleLaneControl({ _turnRev: 8 }, NOW), false, 'a control with no announced busy edge cannot invent settlement proof')
})
