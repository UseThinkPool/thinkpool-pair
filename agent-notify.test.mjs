/* Unit tests for bridge/agent-notify.mjs — the agent-push decision layer.
   Sits alongside bridge/test-permission-gate.mjs (the other pure-bridge
   contract test). Run: node --test bridge/agent-notify.test.mjs

   Contract rows (docs/specs/2026-07-09-code-notifications-rework.md):
     · turn-done never fires for spawned / flow-lane / aborted / short turns
     · needs-input fires only AFTER the grace window
     · needs-input retracts when the card resolves (any of the 3 paths) */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  isUserFacingLane, clipSummary, shouldNotifyTurnDone, shouldRecordTurnDone, permissionSummary,
  createPermNotifier, DEFAULT_MIN_TURN_MS, DEFAULT_PERM_GRACE_MS,
} from './agent-notify.mjs'

// A hand-cranked clock + scheduler. No real timers, no sleeps.
function fakeTimers() {
  let seq = 0
  const q = new Map()
  return {
    setTimer: (fn, ms) => { const id = ++seq; q.set(id, { fn, ms }); return id },
    clearTimer: (id) => { q.delete(id) },
    tick: (ms) => { for (const [id, t] of [...q]) { if (t.ms <= ms) { q.delete(id); t.fn() } } },
    pending: () => q.size,
  }
}

// ── isUserFacingLane ──
test('isUserFacingLane: plain + conductor lanes yes; workers, flow slices, and automations no', () => {
  assert.equal(isUserFacingLane({}), true)
  assert.equal(isUserFacingLane({ flowSessionId: 'f1' }), true)          // the conductor a human watches
  assert.equal(isUserFacingLane({ spawnedBy: 't-parent' }), false)       // Dispatch worker lane
  assert.equal(isUserFacingLane({ flowSessionId: 'f1', flowTaskKey: 's2' }), false) // flow slice
  assert.equal(isUserFacingLane({ scheduleRunId: 'run-1' }), false)      // virtual Automations background runtime
  assert.equal(isUserFacingLane(null), false)
})

// ── shouldNotifyTurnDone ──
const T0 = 1_000_000
const done = (o) => shouldNotifyTurnDone({ entry: {}, subtype: 'success', startedAt: T0, now: T0 + 45_000, ...o })

test('turn-done: a long user-facing turn notifies', () => {
  assert.equal(done({}), true)
  assert.equal(done({ subtype: 'error_during_execution' }), true)   // error turns notify (neutral copy)
})

test('turn-done: never for a spawned worker lane or a flow slice lane', () => {
  assert.equal(done({ entry: { spawnedBy: 't-parent' } }), false)
  assert.equal(done({ entry: { flowSessionId: 'f', flowTaskKey: 's1' } }), false)
})

test('turn-done: never when the user pressed Stop (subtype aborted)', () => {
  assert.equal(done({ subtype: 'aborted' }), false)
})

test('turn-done: never below the min-turn threshold (somebody was watching)', () => {
  assert.equal(done({ now: T0 + DEFAULT_MIN_TURN_MS - 1 }), false)
  assert.equal(done({ now: T0 + DEFAULT_MIN_TURN_MS }), true)          // boundary is inclusive
  assert.equal(done({ now: T0 + 5_000, minTurnMs: 1_000 }), true)      // knob honoured
})

test('turn-done: short user-facing turns still record realtime evidence', () => {
  assert.equal(shouldRecordTurnDone({ entry: {}, subtype: 'success', startedAt: T0, now: T0 + 800 }), true)
  assert.equal(shouldRecordTurnDone({ entry: { spawnedBy: 'parent' }, subtype: 'success', startedAt: T0, now: T0 + 800 }), false)
  assert.equal(shouldRecordTurnDone({ entry: {}, subtype: 'aborted', startedAt: T0, now: T0 + 800 }), false)
})

test('turn-done: never for an event outside any turn (no start stamp)', () => {
  // the SDK-regression `error` emitted at init, a stray error after a settle
  assert.equal(done({ startedAt: null }), false)
  assert.equal(done({ now: NaN }), false)
})

// ── clipSummary ──
test('clipSummary: collapses whitespace, clips at the word, ellipsizes', () => {
  assert.equal(clipSummary('  hello\n\n  world  '), 'hello world')
  assert.equal(clipSummary(null), '')
  assert.equal(clipSummary(undefined), '')
  const long = clipSummary('word '.repeat(100))
  assert.ok(long.length <= 201, `got ${long.length}`)
  assert.match(long, /…$/)
  assert.equal(clipSummary('abcdef', 3), 'abc…') // no word boundary → hard clip + ellipsis
  assert.equal(clipSummary('abc', 3), 'abc')     // exactly at the limit → untouched
})

// ── permissionSummary ──
test('permissionSummary: AskUserQuestion → the question(s)', () => {
  assert.equal(permissionSummary({ risk: 'ask', questions: [{ question: 'Which DB?' }] }), 'Which DB?')
  assert.equal(permissionSummary({ questions: [{ question: 'A?' }, { question: 'B?' }] }), 'A? / B?')
})

test('permissionSummary: tool card → "<Tool> <arg>", degrades to the tool name', () => {
  assert.equal(permissionSummary({ toolName: 'Bash', input: { command: 'npm run build' } }), 'Bash npm run build')
  assert.equal(permissionSummary({ toolName: 'Write', input: { file_path: 'src/App.jsx' } }), 'Write src/App.jsx')
  assert.equal(permissionSummary({ toolName: 'Read', input: {} }), 'Read')
  assert.equal(permissionSummary({}), 'A tool')
})

test('permissionSummary: plan card reads as a plan, never as a bare tool name', () => {
  assert.match(permissionSummary({ risk: 'plan', plan: 'Do the thing' }), /^Plan ready: Do the thing$/)
  assert.match(permissionSummary({ risk: 'plan' }), /plan is ready/i)
})

// ── createPermNotifier ──
const notifier = (over = {}) => {
  const armed = [], fired = [], retracted = [], resolved = []
  const timers = fakeTimers()
  const n = createPermNotifier({
    setTimer: timers.setTimer, clearTimer: timers.clearTimer,
    onArm: (id) => armed.push(id), onFire: (id) => fired.push(id),
    onRetract: (id) => retracted.push(id), onResolve: (id) => resolved.push(id),
    ...over,
  })
  return { n, armed, fired, retracted, resolved, timers }
}

test('needs-input: in-app evidence arms immediately and resolves even before push grace', () => {
  const { n, armed, fired, retracted, resolved } = notifier()
  n.arm('c1', {})
  assert.deepEqual(armed, ['c1'])
  n.resolve('c1')
  assert.deepEqual(fired, [])
  assert.deepEqual(retracted, [])
  assert.deepEqual(resolved, ['c1'])
})

test('needs-input: does NOT fire before the grace window elapses', () => {
  const { n, fired, timers } = notifier()
  n.arm('c1', { toolName: 'Bash' })
  timers.tick(DEFAULT_PERM_GRACE_MS - 1)
  assert.deepEqual(fired, [])
  timers.tick(DEFAULT_PERM_GRACE_MS)
  assert.deepEqual(fired, ['c1'])
})

test('needs-input: a card answered inside the grace window never fires, never retracts', () => {
  const { n, fired, retracted, timers } = notifier()
  n.arm('c1', {})
  n.resolve('c1')                       // human clicked at 3s
  timers.tick(DEFAULT_PERM_GRACE_MS)
  assert.deepEqual(fired, [])
  assert.deepEqual(retracted, [])
  assert.equal(timers.pending(), 0)     // timer cleared, no leak
})

test('needs-input: a FIRED card retracts when resolved (approve from another device)', () => {
  const { n, fired, retracted, timers } = notifier()
  n.arm('c1', {})
  timers.tick(DEFAULT_PERM_GRACE_MS)
  assert.deepEqual(fired, ['c1'])
  n.resolve('c1')
  assert.deepEqual(retracted, ['c1'])
  n.resolve('c1')                       // idempotent — no double retract
  assert.deepEqual(retracted, ['c1'])
})

test('needs-input: clearAll (turn end / abort / session close) retracts only what fired', () => {
  const { n, fired, retracted, timers } = notifier()
  n.arm('fired', {}); timers.tick(DEFAULT_PERM_GRACE_MS)
  n.arm('quiet', {})                    // armed after the tick → never fired
  n.clearAll()
  assert.deepEqual(fired, ['fired'])
  assert.deepEqual(retracted, ['fired'])
  assert.equal(n.size(), 0)
  assert.equal(timers.pending(), 0)     // a dead card can never fire later
})

test('needs-input: re-arming the same card id is a no-op (no double banner)', () => {
  const { n, fired, timers } = notifier()
  n.arm('c1', {}); n.arm('c1', {})
  timers.tick(DEFAULT_PERM_GRACE_MS)
  assert.deepEqual(fired, ['c1'])
})

test('needs-input: a throwing sink never escapes into the turn', () => {
  const { n, timers } = notifier({ onFire: () => { throw new Error('REST down') }, onRetract: () => { throw new Error('REST down') } })
  n.arm('c1', {})
  assert.doesNotThrow(() => timers.tick(DEFAULT_PERM_GRACE_MS))
  assert.doesNotThrow(() => n.resolve('c1'))
})
