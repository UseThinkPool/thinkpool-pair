/* ─────────────────────────────────────────────────────────────
   presence.mjs — a throttled wrapper for Supabase Realtime presence
   track(), shared by the account supervisor (account.mjs) and every
   room bridge (bridge.mjs).

   The bug it fixes: supabase-js auto-rejoins a dropped channel and
   re-fires `SUBSCRIBED`; our subscribe handlers re-`track()` presence
   on each one. With no throttle a SINGLE drop can spiral —
     track() → trip the per-client presence rate limit
            → server closes the channel → auto-rejoin → SUBSCRIBED
            → track() → trip again → … forever
   which the server logs as `ClientPresenceRateLimitReached:
   :client_rate_limit_exceeded`. The supervisor stays alive and keeps
   relaying sessions, but its presence never re-sticks, so the dashboard
   reads "No bridge connected" while sessions plainly run (the
   2026-06-17 / -22 / -24 recurrences).

   makeThrottledTrack coalesces bursts to at most one track() per
   window: the FIRST call fires immediately (presence appears fast),
   any further calls inside the window collapse into a single trailing
   fire with the latest payload. At minMs=5000 that's ≤0.2 track/s —
   far under any presence rate limit — so a reconnect storm can never
   trip it, while the steady-state callers (a 15s tick, a token refresh)
   are unaffected (their interval already exceeds the window).
   ───────────────────────────────────────────────────────────── */

// channel: a supabase RealtimeChannel (stable across reconnects — supabase-js
// rejoins the same object, so channel.track stays valid). Returns a function you
// call with the presence payload anywhere you'd have called channel.track(payload).
// onStatus (optional): called with each track()'s server status ('ok' | 'timed out' |
// 'error') so a caller can retain the last one for a postmortem log line. Best-effort —
// a track that throws reports 'error' and never breaks the caller.
export function makeThrottledTrack(channel, { minMs = 5000, onStatus = null } = {}) {
  let last = 0
  let timer = null
  let pending = null
  const fire = async () => {
    timer = null
    last = Date.now()
    const payload = pending
    pending = null
    // Await the track so we can retain its status for the next postmortem. fire() is never
    // awaited by callers, so this stays fire-and-forget — the await only sequences the
    // onStatus callback; it never blocks a caller and a rejection can't escape (caught here).
    try { const status = await channel.track(payload); onStatus?.(status ?? 'ok') }
    catch { onStatus?.('error') /* presence track is best-effort */ }
  }
  return (payload) => {
    pending = payload
    const since = Date.now() - last
    if (since >= minMs) {
      if (timer) { clearTimeout(timer) }
      fire()                                   // leading edge — presence appears immediately
    } else if (!timer) {
      timer = setTimeout(fire, minMs - since)  // trailing edge — coalesce the burst
    }
  }
}

// A service process must not wedge its entire startup behind the first Realtime
// SUBSCRIBED callback. Settle the startup gate on success, a terminal channel state,
// or a bounded timeout while leaving the callback attached for later auto-rejoins.
export function subscribeWithoutStartupDeadlock(channel, onStatus, {
  timeoutMs = 15_000,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  if (!channel?.subscribe || typeof onStatus !== 'function') return Promise.resolve({ connected: false, status: 'unavailable' })
  return new Promise((resolve) => {
    let settled = false
    const finish = (connected, status) => {
      if (settled) return
      settled = true
      clearTimer(timer)
      resolve({ connected, status })
    }
    const timer = setTimer(() => finish(false, 'STARTUP_TIMEOUT'), Math.max(1, Number(timeoutMs) || 1))
    channel.subscribe((status) => {
      onStatus(status)
      if (status === 'SUBSCRIBED') finish(true, status)
      else if (status === 'CLOSED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') finish(false, status)
    })
  })
}

export function recoveryBackoffMs(attempt, { baseMs = 20_000, capMs = 300_000 } = {}) {
  const n = Math.max(0, Math.floor(Number(attempt) || 0))
  return Math.min(Math.max(1, Number(capMs) || 1), Math.max(1, Number(baseMs) || 1) * (2 ** Math.min(n, 10)))
}

// A RealtimeChannel keeps its last presenceState() locally. After CHANNEL_ERROR /
// CLOSED that cache can still contain our own key even though the server (and every
// dashboard subscriber) has already removed it. Treat every subscribe/error edge as
// a new evidence generation: only a presence sync delivered in that generation may
// certify the cached self key.
export function reducePresenceChannelEvidence(state = {}, event, now = Date.now()) {
  const current = {
    subscribedAt: Number(state.subscribedAt) || 0,
    syncSeenAt: Number(state.syncSeenAt) || 0,
  }
  if (event === 'sync') return { ...current, syncSeenAt: now }
  if (event === 'SUBSCRIBED') {
    // A reconnect loop may report SUBSCRIBED repeatedly without ever delivering
    // presence sync. Preserve the first unsynced boundary so retries cannot keep
    // pushing the watchdog deadline out forever.
    if (current.subscribedAt && !current.syncSeenAt) return current
    return { subscribedAt: now, syncSeenAt: 0 }
  }
  if (event === 'CLOSED' || event === 'CHANNEL_ERROR' || event === 'TIMED_OUT') {
    // Likewise, repeated error callbacks are one failure episode until a fresh
    // sync proves recovery.
    if (current.subscribedAt && !current.syncSeenAt) return current
    return { subscribedAt: now, syncSeenAt: 0 }
  }
  return current
}

// Recycling a websocket is useful only when plain HTTP is healthy enough to prove
// this is a Realtime-only wedge. During a full network/Supabase outage, respawning a
// launchd service cannot help and merely creates a restart storm.
export function presenceRecoveryEligible({ claimHeld, lastClaimOkAt, now, maxClaimSilenceMs = 40_000 }) {
  return !!claimHeld && Number.isFinite(lastClaimOkAt) && (now - lastClaimOkAt) < maxClaimSilenceMs
}

/* ─────────────────────────────────────────────────────────────
   presenceSelfEchoVerdict — the pure trigger for the account
   supervisor's presence self-echo watchdog (2026-07-08 recurrence).

   The failure it catches: the supervisor is alive, its claim is held
   (claim_bridge is a plain HTTP RPC, so it stays healthy), children
   serve rooms — yet an anonymous probe of tpacct shows ZERO presence
   keys. After a `realtime CLOSED` blip the channel goes zombie and
   channel.track() lands nowhere, forever. The claim watchdog
   (claimLoopWedged) can't see this — the claim rides HTTP, not the
   socket. The server's presence SYNC is the only proof: if OUR OWN
   key is absent from acct.presenceState() while we're tracking and
   hold the claim, the track never reached the server.

   Given how long our key has been missing (now - selfEchoMissingSince),
   escalate in two stages:
     missing < graceMs                     → 'ok'      (normal; a fresh track takes a beat to echo)
     graceMs ≤ missing < graceMs+respawnMs → 'recycle' (force a full realtime disconnect+reconnect)
     missing ≥ graceMs + respawnMs         → 'respawn' (recycle didn't take → exit; supervisor reruns clean)

   selfEchoMissingSince is 0/null whenever our key is present OR we're
   not tracking; the caller stamps it the first tick the key goes
   missing and clears it the first tick it returns. Extracted + exported
   so the watchdog's trigger is unit-testable without a live socket
   (mirrors claimLoopWedged). Deterministic in `now` — no Date.now here.
   ───────────────────────────────────────────────────────────── */
export function presenceSelfEchoVerdict({ tracking, selfEchoMissingSince, now, graceMs = 60_000, respawnMs = 90_000 }) {
  if (!tracking || !selfEchoMissingSince) return 'ok'
  const missingMs = now - selfEchoMissingSince
  if (missingMs >= graceMs + respawnMs) return 'respawn'
  if (missingMs >= graceMs) return 'recycle'
  return 'ok'
}

// A presence respawn only helps a LOCAL zombie socket. When Supabase's presence service
// itself is degraded (2026-10-13 "Realtime latency … affecting the presence feature"),
// the HTTP claim stays healthy, every track times out, and each exit(1) tears down every
// room and re-joins every channel — more join load on an already struggling service, a
// respawn every ~150s for the whole incident. `history` is the persisted list of recent
// presence-respawn timestamps (the process exits, so it lives on disk). If one already
// happened inside the window and didn't fix it, stay up and keep recycling in-process.
export function presenceRespawnAllowed({ history, now, windowMs = 20 * 60_000, max = 1 }) {
  const recent = (Array.isArray(history) ? history : []).filter((t) => Number.isFinite(t) && t <= now && now - t < windowMs)
  return recent.length < max
}

// A respawn takes every room down with it, including any agent in the middle of a turn. The
// rooms own their own connections and usually still work, so a missing account presence is
// not worth a killed turn: keep recycling the socket while an agent works, for at most
// `activeMaxMs` (2026-12-30: a respawn after 150 s cut off a running turn).
export function presenceRespawnHeld({ missingMs, agentActive, activeMaxMs = 30 * 60_000 }) {
  return agentActive === true && missingMs < activeMaxMs
}

// Turn the supervisor's raw account-channel observation into the state consumed by
// presenceSelfEchoVerdict. A successful SUBSCRIBED callback is enough to start a
// bounded startup grace period even when Supabase never sends the first presence
// sync. Without that bound, `syncSeenAt === 0` disabled the watchdog forever: the
// HTTP claim stayed healthy while account presence and every private pair bus were
// dead, so a genuinely live partner room was reported as offline indefinitely.
//
// Once a sync has been seen, the original fail-safe still applies normally: a
// present self key clears the episode; a missing key starts at the observation tick.
export function presenceSelfEchoObservation({
  tracking,
  subscribedAt,
  syncSeenAt,
  present,
  missingSince,
  now,
  graceMs = 60_000,
  respawnMs = 90_000,
}) {
  if (!tracking || !subscribedAt) return { missingSince: 0, verdict: 'ok' }
  if (syncSeenAt && present) return { missingSince: 0, verdict: 'ok' }
  const nextMissingSince = missingSince || (syncSeenAt ? now : subscribedAt)
  return {
    missingSince: nextMissingSince,
    verdict: presenceSelfEchoVerdict({
      tracking,
      selfEchoMissingSince: nextMissingSince,
      now,
      graceMs,
      respawnMs,
    }),
  }
}

/* ─────────────────────────────────────────────────────────────
   createPresenceTrackBreaker — presence-less fallback for one room channel.

   2026-10-13 (Supabase "Realtime … instability affecting the presence feature"):
   on some topics, a client that calls channel.track() gets "track timed out" and
   its channel killed by the server (phx_error → "transport failure") every ~6s.
   The SAME topic stays healthy for clients that only receive presence or don't
   use it at all — measured A/B/C on live rooms: track 8–10 errors/90s, no-track 0.
   So the fallback is: stop tracking on that channel and prove liveness with a
   broadcast beat instead (bridge-beat / peer-beat), then probe once per cooldown
   and return to presence when a track succeeds.

     fail()       a track timed out/errored, or the channel died right after a track.
                  ≥failuresToOpen inside windowMs → 'opened' (stop tracking).
     allowTrack() closed → true. Open → false until cooldownMs passed, then ONE
                  probe (true) and the cooldown re-arms (a failed probe costs one
                  channel kill per cooldown, not a storm).
     ok()         a track succeeded → closes an open breaker ('closed').
   Deterministic in `now` for tests.
   ───────────────────────────────────────────────────────────── */
export function createPresenceTrackBreaker({ failuresToOpen = 2, windowMs = 60_000, cooldownMs = 10 * 60_000, now = Date.now, openedAt: restoredOpenedAt = 0, onChange = null } = {}) {
  let failures = []
  // A restored open state (e.g. a reloaded page) applies only inside its cooldown.
  let openedAt = Number.isFinite(restoredOpenedAt) && restoredOpenedAt > 0 && now() - restoredOpenedAt < cooldownMs && restoredOpenedAt <= now() ? restoredOpenedAt : 0
  const changed = () => { try { onChange?.(openedAt) } catch { /* persistence is best-effort */ } }
  return {
    fail() {
      const t = now()
      failures = failures.filter((f) => t - f < windowMs)
      failures.push(t)
      if (!openedAt && failures.length >= failuresToOpen) { openedAt = t; failures = []; changed(); return 'opened' }
      if (openedAt) { openedAt = t; changed() }   // a failed probe re-arms the full cooldown
      return openedAt ? 'open' : 'counting'
    },
    ok() {
      failures = []
      if (!openedAt) return 'closed-already'
      openedAt = 0
      changed()
      return 'closed'
    },
    allowTrack() {
      if (!openedAt) return true
      const t = now()
      if (t - openedAt < cooldownMs) return false
      openedAt = t                 // one probe per cooldown
      return true
    },
    isOpen: () => openedAt > 0,
  }
}
