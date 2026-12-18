// P0 steer-latency instrumentation contract.
//
// Two halves, because the surface has two halves:
//   * the pure ring + report helpers (unit-tested directly), and
//   * the bridge.mjs / claude-session.mjs wiring (source-shape assertions —
//     bridge.mjs is an entry script with no exports, so it is not importable).
//
// Behavior-neutrality is the whole point of P0, so the assertions below pin the
// three properties the brief requires: every stamp is populated for a steered
// turn, the fold observer is observation-only (no new event kind, no reorder,
// no await, no mutation of the event), and the absence of the ring changes
// nothing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { STEER_LATENCY_MAX, recordSteerSample, steerLatencyReport } from './durable-command-journal.mjs'

const bridge = readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
const claudeSession = readFileSync(new URL('./claude-session.mjs', import.meta.url), 'utf8')
const mcpRecorder = readFileSync(new URL('./mcp-flight-recorder.mjs', import.meta.url), 'utf8')

const sample = (o = {}) => ({ cid: 'c', tSendClient: null, tRecv: null, tPrepDone: null, tPush: null, tFold: null, ...o })

// --- the ring --------------------------------------------------------------

test('recordSteerSample bounds the ring at STEER_LATENCY_MAX, keeps the newest, and never mutates the input', () => {
  let ring = []
  for (let i = 0; i < STEER_LATENCY_MAX + 6; i++) ring = recordSteerSample(ring, sample({ cid: `c${i}` }))
  assert.equal(ring.length, STEER_LATENCY_MAX)
  assert.equal(ring[0].cid, `c${STEER_LATENCY_MAX + 6 - STEER_LATENCY_MAX}`)
  assert.equal(ring[ring.length - 1].cid, `c${STEER_LATENCY_MAX + 5}`)

  const before = [sample({ cid: 'a' })]
  const after = recordSteerSample(before, sample({ cid: 'b' }))
  assert.equal(before.length, 1, 'the source ring must be left untouched')
  assert.equal(after.length, 2)
  assert.notEqual(after, before)
})

test('recordSteerSample tolerates an absent or non-array ring (disarm changes nothing)', () => {
  assert.equal(recordSteerSample(undefined, sample()).length, 1)
  assert.equal(recordSteerSample(null, sample()).length, 1)
  assert.equal(recordSteerSample('nope', sample()).length, 1)
})

// --- the report ------------------------------------------------------------

test('steerLatencyReport says there is nothing to report for an empty or absent ring', () => {
  assert.match(steerLatencyReport([]), /no steer samples recorded/)
  assert.match(steerLatencyReport(undefined), /no steer samples recorded/)
  assert.match(steerLatencyReport(null), /no steer samples recorded/)
})

test('steerLatencyReport reports per-hop count, p50, p95 and max', () => {
  // recv->prep deltas 1..10 ms, so nearest-rank p50 = 5, p95 = 10, max = 10.
  const ring = Array.from({ length: 10 }, (_, i) => sample({ tRecv: 1_000, tPrepDone: 1_000 + (i + 1) }))
  const out = steerLatencyReport(ring)
  assert.match(out, /10 steer samples/)
  // A turn can hold more than one steer, so samples must not be labelled as turns.
  assert.doesNotMatch(out, /steered turns/)
  assert.match(out, /recv->prep\s+n=\s*10\s+p50=\s*5ms\s+p95=\s*10ms\s+max=\s*10ms/)
})

test('steerLatencyReport labels the cross-clock send->recv hop and never mixes it into bridge-local hops', () => {
  const out = steerLatencyReport([sample({ tSendClient: 1_000, tRecv: 1_300, tPrepDone: 1_310 })])
  // The cross-clock delta is recorded as measured...
  assert.match(out, /send->recv\s+n=\s*1\s+p50=\s*300ms/)
  // ...and the caveat is stated in the output itself.
  assert.match(out, /crosses clocks/)
  assert.match(out, /clock skew \+ network/)
  // The bridge-local hop is unaffected by the cross-clock delta.
  assert.match(out, /recv->prep\s+n=\s*1\s+p50=\s*10ms/)
})

test('steerLatencyReport counts only the hops a partial sample actually has (fold still pending)', () => {
  const out = steerLatencyReport([sample({ tSendClient: 1_000, tRecv: 1_050, tPrepDone: 1_060, tPush: 1_070, tFold: null })])
  assert.match(out, /prep->push\s+n=\s*1/)
  assert.match(out, /push->fold\s+n=\s*0\s+\(no samples\)/)
})

test('steerLatencyReport ignores a negative or non-finite hop rather than reporting it', () => {
  const out = steerLatencyReport([sample({ tRecv: 2_000, tPrepDone: 1_000 })]) // prep before recv: nonsense
  assert.match(out, /recv->prep\s+n=\s*0\s+\(no samples\)/)
})

// --- bridge.mjs wiring -----------------------------------------------------

test('bridge.mjs carries the lane ring and wires all five P0 stamps', () => {
  assert.match(bridge, /recordSteerSample, steerLatencyReport \} from '\.\/durable-command-journal\.mjs'/)
  assert.match(bridge, /mcpFlight: normalizeMcpFlight\(mcpFlight\), steerLatency: \[\], session: null, recovered: false,/)
  assert.match(bridge, /tSendClient: Number\.isFinite\(Number\(payload\.clientTs\)\) \? Number\(payload\.clientTs\) : null/)
  assert.match(bridge, /tRecv: Number\(s\.commandJournal\?\.find\(\(r\) => r\.cid === turnCid\)\?\.createdAt\) \|\| Date\.now\(\)/)
  assert.match(bridge, /if \(steerT\) steerT\.tPrepDone = Date\.now\(\)/)
  assert.match(bridge, /const tPush = Number\(s\.session\?\.lastSteerPushAt\) \|\| null/)
  // The fold is bound to the steer's own turn and records the event kind.
  assert.match(bridge, /p\.sample\.tFold = Number\(evt\.ts\) \|\| Date\.now\(\)/)
  assert.match(bridge, /p\.sample\.tFoldKind = String\(evt\.kind \|\| ''\)/)
  assert.match(bridge, /Number\(p\.turnRev\) === rev && Number\(evt\.ts\) >= p\.tPush/)
  // A bounded FIFO (not one slot) keeps several in-flight steers from overwriting.
  assert.match(bridge, /pending\.push\(\{ sample: steerT, tPush, turnRev: Number\(s\._turnRev\) \|\| null \}\)/)
  assert.match(bridge, /s\._steerFoldPending = pending\.slice\(-8\)/)
  assert.match(bridge, /s\.steerLatency = recordSteerSample\(s\.steerLatency, steerT\)/)
})

test('the t_push sample only lands when THIS call steered, so a stale getter value cannot be misread', () => {
  // The freshness guard compares the push instant against t_prep_done.
  assert.match(bridge, /if \(steerT && accepted !== false\) \{[\s\S]*?tPush >= steerT\.tPrepDone/)
})

test('the fold observer is observation-only: no await, no emit, no reordering, no event mutation', () => {
  const foldAt = bridge.indexOf('if (Array.isArray(entry._steerFoldPending)')
  assert.ok(foldAt > 0, 'the fold observer must exist')
  const foldCode = bridge.slice(foldAt, bridge.indexOf('if (terminalBoundary) {', foldAt))
  assert.match(foldCode, /Number\(p\.turnRev\) === rev && Number\(evt\.ts\) >= p\.tPush/)
  assert.doesNotMatch(foldCode, /await/, 'observation only: no extra await')
  assert.doesNotMatch(foldCode, /bcast\(|emit\(/, 'observation only: emits nothing')
  assert.doesNotMatch(foldCode, /evt\.\w+\s*=/, 'observation only: never mutates the event')
  // An absent ring is a no-op: the guard checks the array first.
  assert.match(foldCode, /if \(Array\.isArray\(entry\._steerFoldPending\) && entry\._steerFoldPending\.length\)/)
})

test('a settled turn cannot leave a stale sample that folds on a later unrelated event', () => {
  assert.match(bridge, /A settled turn can no longer fold: drop its unmatched samples\./)
  assert.match(bridge, /entry\._steerFoldPending = entry\._steerFoldPending\.filter\(\(p\) => Number\(p\.turnRev\) !== settledRev\)/)
})

test('the report discloses the ring cap and the Claude-only instrumentation surface', () => {
  assert.match(steerLatencyReport([]), /Claude instrumentation only/)
  const out = steerLatencyReport([sample({ tRecv: 1_000, tPrepDone: 1_001 })])
  assert.match(out, /ring cap 64, newest kept/)
})

test('send->recv keeps a negative (client clock ahead) and counts it; bridge-local hops still drop nonsense', () => {
  const out = steerLatencyReport([sample({ tSendClient: 1_100, tRecv: 1_000, tPrepDone: 990 })])
  assert.match(out, /send->recv\s+n=\s*1\s+p50=\s*-100ms/)
  assert.match(out, /neg=1/)
  assert.match(out, /recv->prep\s+n=\s*0\s+\(no samples\)/)
})

test('the report shows which event kind stamped the fold', () => {
  const out = steerLatencyReport([sample({ tPush: 1_000, tFold: 1_050, tFoldKind: 'result' })])
  assert.match(out, /fold event kinds: result 1/)
  // The report must not present push->fold as model-fold latency: an in-flight
  // event (stream delta, retry notice, tool output) also satisfies it.
  assert.match(out, /NOT necessarily a new model call/)
  assert.match(out, /already in flight and are not a model fold/)
  assert.match(out, /result\/error fold means the steer never folded/)
  assert.doesNotMatch(out, /terminal\/stall fold/)
})

test('the report discloses steered samples still waiting for their first post-push event', () => {
  const pending = steerLatencyReport([sample({ tRecv: 1_000, tPrepDone: 1_001 })], { pending: 2 })
  assert.match(pending, /2 steered samples still awaiting a first post-push event/)
  assert.match(pending, /never gets a t_fold/)
  // Absent or zero pending adds nothing.
  assert.doesNotMatch(steerLatencyReport([sample({ tRecv: 1_000, tPrepDone: 1_001 })]), /awaiting a first post-push event/)
  assert.doesNotMatch(steerLatencyReport([], { pending: 0 }), /awaiting a first post-push event/)
  // Pending is disclosed even when no sample has landed in the ring yet.
  assert.match(steerLatencyReport([], { pending: 1 }), /1 steered sample still awaiting/)
})

test('/steer-latency is a debug control line that reads the lane ring (no new UI)', () => {
  assert.match(bridge, /if \(\/\^\\\/steer-latency\\s\*\$\/\.test\(text\)\) \{[\s\S]*?ctlLine\(steerLatencyReport\(s\.steerLatency, \{ pending: Array\.isArray\(s\._steerFoldPending\) \? s\._steerFoldPending\.length : 0 \}\)\)/)
})

test('the ring is lane-local: it is not added to the persisted lane payload', () => {
  // mcpFlight is persisted; steerLatency must NOT be persisted alongside it.
  assert.doesNotMatch(bridge, /mcpFlight: entry\.mcpFlight[^\n]*steerLatency/)
})

test('the MCP flight recorder contract is untouched', () => {
  assert.doesNotMatch(mcpRecorder, /steer/i)
})

// --- claude-session.mjs wiring ---------------------------------------------

test('claude-session exposes a read-only lastSteerPushAt and keeps sendTurn unchanged', () => {
  assert.match(claudeSession, /let lastSteerPushAt = 0/)
  assert.match(claudeSession, /get lastSteerPushAt\(\) \{ return lastSteerPushAt \},/)
  // The steer push site stamps it alongside lastSteerAt.
  assert.match(claudeSession, /lastSteerAt = Date\.now\(\); lastSteerPushAt = lastSteerAt;/)
  // sendTurn's signature and its public shape are unchanged.
  assert.match(claudeSession, /sendTurn\(text, options = \{\}\) \{/)
  // It resets with the turn so a finished turn cannot leave a stale push instant.
  assert.match(claudeSession, /lastSteerAt = 0; lastSteerPushAt = 0/)
})
