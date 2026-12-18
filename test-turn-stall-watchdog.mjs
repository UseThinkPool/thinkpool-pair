/* ─────────────────────────────────────────────────────────────
   test-turn-stall-watchdog.mjs — turn-stall watchdog (2026-07-08 hardening).
   Run: node bridge/test-turn-stall-watchdog.mjs

   The bug: a structured turn can stall with the SDK's `for await` blocked INSIDE an
   internal retry — no event, no throw — so the catch never runs and nothing reaches the
   room. On 2026-07-08 an Anthropic 529-overload window hung a turn for 14 minutes with
   zero output until it was aborted by hand. The watchdog turns that silent wedge into:
     • a visible "model call still active (Ns)" note at 90s,
     • an abort of the hung call + a single auto-retry of the turn at 5 min,
     • a force-stop + "send again" if that one retry ALSO stalls,
     • and NEVER a swallowed error.

   stallDecision (when) + stallEvent (what to surface) are pure, so this drives them against
   a FAKE CLOCK with a mutable state object mirroring the real setInterval — no SDK, no auth,
   no network. (The abort/re-push MECHANICS are a closure over the live query; their observable
   output is the surfaced events asserted here.)

     SD  stallDecision thresholds + the retry-once → giveup transition
     SE  stallEvent wording / shape / never-null-for-an-action (no swallowed stall)
     WD  a fake event stream goes silent: status fires once → abort+retry → error surfacing
     LV  a real event mid-stall clears the banner + resets the silence clock (no spurious status)
   ───────────────────────────────────────────────────────────── */
import { stallDecision, stallEvent, isCompactTurn } from './turn-stall.mjs'

let failures = 0
const ok = (cond, label) => { console.log(`${cond ? '✓' : '✗'} ${label}`); if (!cond) failures++ }

const STALL_MS = 90000
const FORCE_STOP_MS = 300000
const base = { stallMs: STALL_MS, forceStopMs: FORCE_STOP_MS }

// ── SD: stallDecision ──
{
  // Idle / awaiting a human is never a wedge.
  ok(stallDecision({ ...base, turnActive: false, awaitingUser: 0, quietMs: 999999, stalledSent: false, stallRetried: false }) === 'none', 'SD idle turn → none')
  ok(stallDecision({ ...base, turnActive: true, awaitingUser: 1, quietMs: 999999, stalledSent: false, stallRetried: false }) === 'none', 'SD awaiting a human decision → none (not a wedge)')
  // Below the stall threshold → nothing.
  ok(stallDecision({ ...base, turnActive: true, awaitingUser: 0, quietMs: 89000, stalledSent: false, stallRetried: false }) === 'none', 'SD quiet < 90s → none')
  // Past 90s, first time → status; then suppressed (one note, not a storm).
  ok(stallDecision({ ...base, turnActive: true, awaitingUser: 0, quietMs: 91000, stalledSent: false, stallRetried: false }) === 'status', 'SD quiet > 90s, not yet noted → status')
  ok(stallDecision({ ...base, turnActive: true, awaitingUser: 0, quietMs: 120000, stalledSent: true, stallRetried: false }) === 'none', 'SD status already sent → none (no storm)')
  // Past 5 min, no retry yet → retry; after the one retry → giveup.
  ok(stallDecision({ ...base, turnActive: true, awaitingUser: 0, quietMs: 301000, stalledSent: true, stallRetried: false }) === 'retry', 'SD quiet > 5min, no retry yet → retry')
  ok(stallDecision({ ...base, turnActive: true, awaitingUser: 0, quietMs: 301000, stalledSent: true, stallRetried: true }) === 'giveup', 'SD quiet > 5min, already retried → giveup')
}

// ── CP: a compaction is legitimately silent — never banner it, never abort it ──
// Regression for room 1TV7B59A / lane 9ad2e6bf, 2026-07-09 20:00 (seq 1210-1215): a manual
// /compact on a ~618k-token context went quiet past FORCE_STOP_MS, the watchdog fired 'retry',
// retryStalledTurn aborted the query, and the room got `AbortError: Compaction canceled.` with
// the context untouched. The exact 305s from that log is asserted below.
{
  const cbase = { ...base, compactForceStopMs: 1200000 }
  const at = (quietMs, extra = {}) => stallDecision({ ...cbase, turnActive: true, awaitingUser: 0, stalledSent: false, stallRetried: false, compacting: true, quietMs, ...extra })
  ok(at(95000) === 'none', 'CP compaction quiet > 90s → none (the compact indicator owns that state)')
  ok(at(305000) === 'none', 'CP compaction quiet 305s → none (the exact live abort that canceled a real compaction)')
  ok(at(305000, { stalledSent: true }) === 'none', 'CP compaction never retries regardless of banner state')
  ok(at(1199000) === 'none', 'CP compaction just under its 20min ceiling → still none')
  ok(at(1201000) === 'giveup', 'CP compaction past its own ceiling → giveup (force-stop, never an abort+retry)')
  // compacting:false must leave the old timeline byte-for-byte intact.
  ok(stallDecision({ ...cbase, turnActive: true, awaitingUser: 0, quietMs: 305000, stalledSent: true, stallRetried: false, compacting: false }) === 'retry', 'CP a NORMAL turn still aborts+retries at 5min')
  ok(stallDecision({ ...base, turnActive: true, awaitingUser: 0, quietMs: 91000, stalledSent: false, stallRetried: false }) === 'status', 'CP default compacting=false → unchanged 90s note')
  // Idle/awaiting still win over compacting.
  ok(at(999999, { turnActive: false }) === 'none', 'CP idle beats compacting')
}

// ── IC: isCompactTurn — the shared predicate the watchdog + the re-push guard agree on ──
{
  ok(isCompactTurn('/compact') === true, 'IC bare /compact')
  ok(isCompactTurn('  /compact  ') === true, 'IC leading whitespace tolerated')
  ok(isCompactTurn('/compact focus on the bridge work') === true, 'IC /compact with focus instructions')
  ok(isCompactTurn('/compaction') === false, 'IC word-boundary: /compaction is not /compact')
  ok(isCompactTurn('please /compact') === false, 'IC must be the leading token')
  ok(isCompactTurn('/usage') === false && isCompactTurn('') === false && isCompactTurn(null) === false, 'IC other/empty/null')
}

// ── SE: stallEvent ──
{
  const st = stallEvent('status', 95000)
  ok(st?.kind === 'active-status' && st.retrying == null, 'SE status → transient active status, with no invented retry')
  ok(st.message === 'model call still active (95s)', 'SE status message reports only the known active turn with elapsed seconds')
  ok(!/stall|retry/i.test(st.message), 'SE 90s note does not claim a stall or retry before either is true')
  ok(st.sinceMs === 95000, 'SE status carries sinceMs for the banner')

  const rt = stallEvent('retry', 305000)
  ok(rt?.kind === 'error' && rt.recoverable === true, 'SE retry → recoverable error (surfaced, not swallowed)')
  ok(/aborting the hung call and retrying/i.test(rt.message), 'SE retry message says it is aborting + retrying')

  const gv = stallEvent('giveup', 610000)
  ok(gv?.kind === 'error' && gv.recoverable === true, 'SE giveup → recoverable error')
  ok(/send again to resume/i.test(gv.message), 'SE giveup message tells the human to resend')

  ok(stallEvent('none', 1000) === null, 'SE none → no event')
  // Every ACTION surfaces something — a stall is never swallowed.
  ok(['status', 'retry', 'giveup'].every(a => stallEvent(a, 100000) != null), 'SE every action produces a surfaced event')
}

// ── WD: drive a fake, silent event stream through the real dispatch shape ──
// Mirror the setInterval: a mutable state + a clock we advance by hand. Collect every
// surfaced event and every dispatched action so we can assert the ordered timeline.
function makeWatchdog() {
  const state = { turnActive: true, awaitingUser: 0, lastEvtTs: 0, stalledSent: false, stallRetried: false, forceStopped: false }
  const emitted = []
  const actions = []
  let now = 0
  // A real SDK event arriving: stamps liveness + clears the one-shot stall flag.
  const sdkEvent = () => { state.lastEvtTs = now; state.stalledSent = false }
  // One watchdog tick at the current clock (the setInterval body, verbatim in spirit).
  const tick = () => {
    const quietMs = now - state.lastEvtTs
    const action = stallDecision({ ...base, turnActive: state.turnActive, awaitingUser: state.awaitingUser, quietMs, stalledSent: state.stalledSent, stallRetried: state.stallRetried })
    actions.push(action)
    if (action === 'none') return action
    const ev = stallEvent(action, quietMs)
    if (ev) emitted.push(ev)
    if (action === 'status') { state.stalledSent = true; return action }
    if (action === 'retry') {
      // The mechanics (abort + re-run) are a closure in prod; here we model their
      // OBSERVABLE effect: bound to one retry, then the turn is re-armed on a fresh clock.
      state.forceStopped = true; state.stallRetried = true
      state.turnActive = true; state.lastEvtTs = now; state.stalledSent = false
      return action
    }
    // giveup
    state.forceStopped = true; state.turnActive = false
    return action
  }
  const advance = (ms) => { now += ms }
  return { state, emitted, actions, tick, advance, sdkEvent }
}

{
  const wd = makeWatchdog()
  // Turn goes silent immediately. Tick every 5s like the real interval.
  const tickFor = (ms) => { for (let t = 0; t < ms; t += 5000) { wd.advance(5000); wd.tick() } }

  tickFor(85000)   // still under 90s
  ok(wd.emitted.length === 0, 'WD no banner before 90s of silence')

  tickFor(10000)   // cross 90s
  const notes = wd.emitted.filter(e => e.kind === 'active-status')
  ok(notes.length === 1, 'WD exactly one active status fires at ~90s (no storm)')
  ok(/still active/.test(notes[0].message) && !/stall|retry/i.test(notes[0].message), 'WD 90s status keeps normal thinking truthful')

  // Keep silent toward 5 min from the ORIGINAL last event. The status emit must NOT have
  // reset the silence clock, so the abort+retry lands on schedule.
  tickFor(210000)  // now ~305s of real silence
  const firstErr = wd.emitted.find(e => e.kind === 'error')
  ok(firstErr && /aborting the hung call/i.test(firstErr.message), 'WD abort+retry error surfaces at ~5min of silence')
  ok(wd.state.stallRetried === true, 'WD retry consumed the one-shot budget')
  ok(wd.state.turnActive === true, 'WD turn re-armed after the retry (prompt preserved, continues)')

  // The retried turn ALSO goes silent. Status fires again on the fresh clock, then giveup.
  tickFor(95000)   // 90s+ of silence on the retried turn
  ok(wd.emitted.filter(e => e.kind === 'active-status').length === 2, 'WD retried turn re-shows the active status')
  tickFor(220000)  // to 5min+ on the retried turn
  const giveups = wd.emitted.filter(e => e.kind === 'error' && /send again/i.test(e.message))
  ok(giveups.length === 1, 'WD one auto-retry only → the second stall gives up with "send again"')
  ok(wd.state.turnActive === false, 'WD giveup force-stops the turn so between-turns updates unblock')
  ok(!wd.actions.includes('retry') || wd.actions.filter(a => a === 'retry').length === 1, 'WD retried at most once across the whole timeline')
}

// ── LV: a real event mid-stall proves the turn is alive → clears the banner, no spurious retry ──
{
  const wd = makeWatchdog()
  const tickFor = (ms) => { for (let t = 0; t < ms; t += 5000) { wd.advance(5000); wd.tick() } }
  tickFor(95000)   // stall banner fires
  ok(wd.emitted.filter(e => e.kind === 'active-status').length === 1, 'LV active status fired during the quiet period')
  wd.sdkEvent()    // the model produced output — it was alive after all
  tickFor(120000)  // 2 min more, but the clock reset means we are well under 5 min
  ok(!wd.emitted.some(e => e.kind === 'error'), 'LV a real event resets the silence clock → no bogus abort/retry')
}

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED')
process.exit(failures ? 1 : 0)
