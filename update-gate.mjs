/* update-gate.mjs — pure predicates for the between-turns update apply (Slice 3
   nudge protocol, spec docs/specs/2026-06-19-bridge-unified-launcher.md Part 2).

   Extracted import-safe so the "safe to restart now" rule is unit-tested and can't
   drift. Contract #1: an update only applies at idle / between turns — never mid-turn.
   bridge.mjs runs the bridge on import (can't be imported by a test), so the gate
   lives here. */

import { blockingPendingCount } from './profile-offers.mjs'

// Supervisor side: is it safe to restart the account bridge to apply a pending
// update? True iff a pending update exists, we're not already stopping, EVERY served
// child is idle (a child reports idle=false while a turn is in flight — that's what
// keeps Contract #1), AND either a user requested apply (clicked the chip) OR the
// unattended fallback has observed the full quiet window. A room being open is not
// activity and must not indefinitely hold an opted-in update.
export function isSafeToRestart({ pendingUpdate, stopping = false, childIdle, childBetween, childPeer, requested = false }) {
  if (!pendingUpdate || stopping) return false
  if (requested) {
    // Explicit "apply" → restart at the next BETWEEN-TURNS gap (no turn in flight),
    // NOT the full quiet window — in an active room that 90s of silence never comes,
    // so the click would otherwise do nothing. Fall back to childIdle when a child
    // doesn't report `between` (older child during the mixed-version update itself).
    const gate = childBetween instanceof Map ? childBetween : childIdle
    for (const ready of gate.values()) if (!ready) return false       // any busy child → wait (Contract #1)
    return true
  }
  for (const idle of childIdle.values()) if (!idle) return false      // unattended: full idle window
  return true                                                         // unattended: every child is safely quiet → auto-apply
}

// A lane's background tasks (run_in_background Bash, background subagents) live
// inside its CLI process: restarting the bridge kills them, and their completion is
// what wakes the agent to finish the work. Hold an update, and the parking of a finished
// worker, for them; bounded so a forgotten dev server cannot block either forever.
export const BACKGROUND_HOLD_MAX_MS = 30 * 60_000
export function backgroundWorkHolds (session, now = Date.now(), maxMs = BACKGROUND_HOLD_MAX_MS) {
  const count = Number(session?.backgroundTaskCount) || 0
  const since = Number(session?.backgroundSince) || 0
  if (count <= 0 || since <= 0) return false
  return now - since < maxMs
}

// Child/standalone side: is any structured session mid-turn? Used both to gate a
// local apply and to make the idle heartbeat honest (idle=false while a turn runs).
// Accepts a sessions Map whose entries expose turnActive directly or via .session.
export function turnInFlight(sessions, now = Date.now()) {
  for (const s of (sessions?.values?.() || [])) {
    const ta = s && (typeof s.session?.turnActive === 'boolean' ? s.session.turnActive : s.turnActive)
    // A permission / question resolver is process-local. Restarting while one is
    // pending destroys the only promise the eventual durable decision can wake,
    // even when the runtime has temporarily reported turnActive=false. A Remember
    // this? offer is the exception: it is stored on disk and raised again after a
    // restart, so it never holds one (Max 2026-12-24: an unanswered offer in an
    // idle room kept a requested update queued).
    const settled = s?._busyAnn === false && Number(s?._turnRev) > 0
      && Number(s?._settledTurnRev) === Number(s?._turnRev)
    // The same completion receipt drives the room roster. A runtime getter may
    // remain true after its result; only this exact turn's receipt can override it.
    if (s?._initialDispatchPending === true || s?._busyAnn === true
      || (ta && !settled) || blockingPendingCount(s?.pending) > 0
      || backgroundWorkHolds(s?.session ?? s, now)) return true
  }
  return false
}

// Child side: is this room held by a card a person must answer? Lets the
// dashboard say so instead of implying an agent is still working.
export function awaitingAnswer(sessions) {
  for (const s of (sessions?.values?.() || [])) if (blockingPendingCount(s?.pending) > 0) return true
  return false
}

// Restarting a room process helps only when the HTTP control plane is reachable and
// Realtime alone is wedged. During a total network outage it destroys healthy local
// agent processes and cannot improve connectivity. Preserve a live turn or permission
// decision for five minutes, then restart and recover it from persisted state: an
// unbounded hold makes a dead room impossible to answer, so the turn can never settle.
export function realtimeRecoveryDecision({ brokenSince, now, httpHealthy, activeTurn, graceMs = 60_000, activeTurnMaxMs = 300_000 }) {
  const brokenMs = now - brokenSince
  if (!brokenSince || brokenMs < graceMs) return 'wait'
  if (!httpHealthy) return 'hold-offline'
  if (activeTurn && brokenMs < activeTurnMaxMs) return 'hold-active'
  return 'restart'
}

// Supervisor side: did an unattended handoff to THIS version fail recently? A failed
// handoff rolls back to the running version, whose next poll sees the same @latest and
// arms the same handoff again — 2026-10-13: 0.7.465 → 0.7.464 → 0.7.465 every few
// minutes while Supabase presence was degraded (readiness can't be proven), and the
// overlapping handoffs ended with NO account service installed. Back off for
// `windowMs` after a failure; an explicit user "apply" still goes through.
export function updateRecentlyFailed({ status, statusMtimeMs, version, now, windowMs = 2 * 3600_000 }) {
  if (!status || status.ok !== false || !version || status.version !== version) return false
  if (!Number.isFinite(statusMtimeMs) || statusMtimeMs > now) return false
  return now - statusMtimeMs < windowMs
}

// The bridge is the ONLY authority on a requested update, so it announces the
// state in account presence and every dashboard renders it as-is. Before this,
// each device saved its own "I asked" record and inferred completion from
// version / generation / room evidence; any mismatch (a newer publish, a closed
// room) pinned "Still waiting for agents" on that one device forever (Max's
// phone, 2026-12-14/15). A fresh process starts idle, so a restart clears every
// device's card by construction.
//   idle       no requested update in flight
//   preparing  staging the published runtime (network/install), sessions keep running
//   waiting    staged + requested; holding for a between-turns gap. waitingOn lists the busy rooms
//              (answer: true when a room is held by a card a person must answer)
//   restarting at the destructive edge: handing off to the new runtime
export function describeUpdateStatus({ requested = false, requestedAt = null, target = null, preparing = false, applying = false, childBetween, childIdle, childAnswer, roomNames } = {}) {
  const base = { target: target || null, requestedAt: Number.isFinite(requestedAt) ? requestedAt : null }
  if (applying) return { state: 'restarting', ...base, waitingOn: [] }
  if (preparing) return { state: 'preparing', ...base, waitingOn: [] }
  if (!requested) return { state: 'idle', target: null, requestedAt: null, waitingOn: [] }
  const gate = childBetween instanceof Map ? childBetween : (childIdle instanceof Map ? childIdle : new Map())
  const waitingOn = [...gate].filter(([, ready]) => !ready)
    .map(([code]) => ({ code, name: (roomNames instanceof Map && roomNames.get(code)) || null, ...(childAnswer instanceof Map && childAnswer.get(code) ? { answer: true } : {}) }))
  return { state: 'waiting', ...base, waitingOn }
}
