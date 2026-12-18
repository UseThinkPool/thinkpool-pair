/* ─────────────────────────────────────────────────────────────
   turn-stall.mjs — the pure decision layer for the structured-turn stall watchdog.

   A structured turn can stall with the SDK's `for await` blocked INSIDE an internal retry
   — no event, no throw — so claude-session's catch never runs and nothing reaches the room.
   The 2026-07-08 incident: an Anthropic 529-overload window hung a turn for 14 minutes with
   zero output until it was aborted by hand. The watchdog in claude-session.mjs turns that
   silent wedge into a visible status, then an abort + one auto-retry, then a force-stop.

   These two functions are the DECISION layer (when to act / what to say). They're pure — no
   SDK, no clock, no I/O — so the stateful loop injects state in and they unit-test against a
   fake clock with zero deps (bridge/test-turn-stall-watchdog.mjs). Same shape + spirit as
   account.mjs's claimLoopWedged / withTimeout. Kept in their OWN module (no SDK import) so the
   test needs neither the agent SDK nor auth. The loop owns the flags + the abort/re-push side
   effects; this only says WHAT to do.
   ───────────────────────────────────────────────────────────── */

// Decide the watchdog action for an ACTIVE turn gone quiet (quietMs = ms since the last
// emitted SDK event). Idle (no turn) or awaiting a HUMAN decision (permission card / plan
// gate / AskUserQuestion) is never a wedge — the turn is correctly idle until the person
// answers. Timeline:
//   quietMs > stallMs (90s)      → 'status'  — surface a truthful active-turn note, ONCE
//   quietMs > forceStopMs        → 'retry'   — abort the hung call, re-run the turn ONCE
//   quietMs > forceStopMs again  → 'giveup'  — the one retry also stalled: force-stop, resend
//
// The owning runtime chooses forceStopMs. Ordinary calls use five minutes;
// Codex Max/Ultra calls use a longer bounded ceiling because those modes can
// legitimately remain room-silent while native reasoning continues.
//
// COMPACTION is the third "silence is not a wedge" case, alongside idle + awaitingUser.
// A `/compact` is ONE model call that summarises the whole transcript and emits NOTHING until
// it lands: measured at 28.5s of dead air on a 54k-token context (bridge/probe-compact.mjs),
// and Max's real compactions carried 397k–618k pre-tokens — minutes of silence. The watchdog
// read that as a wedge, fired 'retry' at 300s, and retryStalledTurn's qAc.abort() KILLED the
// compaction: `AbortError: Compaction canceled.` landed in the shared transcript, the context
// was unchanged, and the retry re-pushed `/compact` to be aborted again. (Room 1TV7B59A, lane
// 9ad2e6bf, seq 1210-1215 on 2026-07-09 20:00 — and the same shape again at seq 2239-2241.)
// So while compacting: never 'status' (the "still retrying" copy is a lie, and the compact
// indicator already owns that UI) and never 'retry' (the abort IS the bug). A genuinely hung
// compaction still recovers at a much longer ceiling — 'giveup' force-stops without aborting.
export function stallDecision({ turnActive, awaitingUser, quietMs, stallMs, forceStopMs, stalledSent, stallRetried, compacting = false, compactForceStopMs = Infinity }) {
  if (!turnActive || awaitingUser > 0) return 'none'
  if (compacting) return quietMs > compactForceStopMs ? 'giveup' : 'none'
  if (quietMs > forceStopMs) return stallRetried ? 'giveup' : 'retry'
  if (!stalledSent && quietMs > stallMs) return 'status'
  return 'none'
}

// Is this turn text a manual compaction request? The SDK recognises `/compact` (optionally
// with focus instructions) as a slash command when the user message is a single text block —
// see claude-session's sendTurn. Exported so the watchdog and the re-push guard agree.
export const isCompactTurn = (text) => /^\s*\/compact\b/.test(String(text || ''))

// The room-facing event for a watchdog action (pure → the exact wording is unit-tested).
// At 90s the runtime is still active and no retry has begun, so this must remain a
// transient active-status instead of claiming either condition. Only retry and
// giveup surface a real watchdog failure through recoverable errors.
export function stallEvent(action, quietMs) {
  const s = Math.round(quietMs / 1000)
  switch (action) {
    case 'status': return { kind: 'active-status', sinceMs: quietMs, message: `model call still active (${s}s)` }
    case 'retry':  return { kind: 'error', recoverable: true, message: `model call stalled ${s}s with no response (upstream overload) — aborting the hung call and retrying the turn once` }
    case 'giveup': return { kind: 'error', recoverable: true, message: `agent went silent for ${s}s — the retry also stalled; force-stopped the turn, send again to resume` }
    default:       return null
  }
}
