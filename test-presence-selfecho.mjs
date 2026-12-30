/* ─────────────────────────────────────────────────────────────
   test-presence-selfecho.mjs — the presence self-echo watchdog trigger
   (2026-07-08 recurrence). Run: node bridge/test-presence-selfecho.mjs

   The bug: the account supervisor is alive, its claim is held (claim_bridge
   is a plain HTTP RPC, so it stays healthy and claimLoopWedged never fires),
   children serve rooms — yet an anonymous probe of tpacct shows ZERO presence
   keys. After a `realtime CLOSED` blip the channel goes zombie and
   channel.track() lands nowhere forever. The server's presence SYNC echoing
   OUR OWN key back is the only proof a track reached the server.

   presenceSelfEchoVerdict is the pure trigger the watchdog uses. It's a pure
   function of (tracking, selfEchoMissingSince, now, graceMs, respawnMs), so no
   socket + no network needed to test it (mirrors claimLoopWedged / CW1).

     SE1  not tracking / not-yet-missing → 'ok' (never escalate a standby bridge)
     SE2  missing but inside the grace window → 'ok'
     SE3  missing ≥ graceMs → 'recycle' (force a full realtime reconnect)
     SE4  still missing ≥ graceMs+respawnMs → 'respawn' (exit for a clean rerun)
     SE5  custom graceMs/respawnMs thresholds honored
     SE6  boundaries are inclusive (≥, not >)
     SE13 respawn budget: one presence respawn per 20 min; later ones hold in-process
   ───────────────────────────────────────────────────────────── */
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-selfecho-'))
process.env.HOME = TMP
process.env.USERPROFILE = TMP

const { presenceRecoveryEligible, presenceRespawnAllowed, presenceRespawnHeld, presenceSelfEchoObservation, presenceSelfEchoVerdict, recoveryBackoffMs, reducePresenceChannelEvidence, subscribeWithoutStartupDeadlock } = await import('./presence.mjs')

let failures = 0
const ok = (cond, label) => { console.log(`${cond ? '✓' : '✗'} ${label}`); if (!cond) failures++ }

const now = 1_000_000
const at = (missingMsAgo, extra = {}) =>
  presenceSelfEchoVerdict({ tracking: true, selfEchoMissingSince: now - missingMsAgo, now, ...extra })

// ── SE1: not tracking, or our key present (missing-since 0) → never escalate ──
ok(presenceSelfEchoVerdict({ tracking: false, selfEchoMissingSince: now - 999_999, now }) === 'ok',
  'SE1 not tracking → ok (a standby bridge is never escalated)')
ok(presenceSelfEchoVerdict({ tracking: true, selfEchoMissingSince: 0, now }) === 'ok',
  'SE1 present (missing-since 0) → ok')

// ── SE2: missing but inside the 60s grace window → ok ──
ok(at(0) === 'ok', 'SE2 just went missing → ok')
ok(at(30_000) === 'ok', 'SE2 missing 30s → ok')
ok(at(59_999) === 'ok', 'SE2 missing 59.999s (just under grace) → ok')

// ── SE3: missing ≥ graceMs (60s) but under respawn threshold → recycle ──
ok(at(60_000) === 'recycle', 'SE3 missing 60s → recycle')
ok(at(100_000) === 'recycle', 'SE3 missing 100s → recycle')
ok(at(149_999) === 'recycle', 'SE3 missing 149.999s (just under respawn) → recycle')

// ── SE4: still missing ≥ graceMs+respawnMs (150s) → respawn ──
ok(at(150_000) === 'respawn', 'SE4 missing 150s (60+90) → respawn')
ok(at(600_000) === 'respawn', 'SE4 missing 600s → respawn (the 564s-stale class)')

// ── SE5: custom thresholds honored ──
ok(at(20_000, { graceMs: 10_000, respawnMs: 20_000 }) === 'recycle',
  'SE5 custom grace=10s → recycle at 20s')
ok(at(35_000, { graceMs: 10_000, respawnMs: 20_000 }) === 'respawn',
  'SE5 custom grace=10s+respawn=20s → respawn at 35s')
ok(at(5_000, { graceMs: 10_000, respawnMs: 20_000 }) === 'ok',
  'SE5 custom grace=10s → ok at 5s')

// ── SE6: boundaries are inclusive (≥) ──
ok(at(60_000) === 'recycle' && at(59_999) === 'ok', 'SE6 grace boundary is inclusive (≥60s)')
ok(at(150_000) === 'respawn' && at(149_999) === 'recycle', 'SE6 respawn boundary is inclusive (≥150s)')

// ── SE7: SUBSCRIBED-without-first-SYNC is bounded, not ignored forever ──
const startup = (subscribedMsAgo, extra = {}) => presenceSelfEchoObservation({
  tracking: true,
  subscribedAt: now - subscribedMsAgo,
  syncSeenAt: 0,
  present: false,
  missingSince: 0,
  now,
  ...extra,
})
ok(startup(59_999).verdict === 'ok', 'SE7 startup without first sync stays inside grace')
ok(startup(60_000).verdict === 'recycle', 'SE7 startup without first sync recycles at grace')
ok(startup(150_000).verdict === 'respawn', 'SE7 startup without first sync respawns after failed recycle window')
ok(presenceSelfEchoObservation({ tracking: false, subscribedAt: now - 999_999, syncSeenAt: 0, present: false, missingSince: now - 999_999, now }).missingSince === 0,
  'SE7 standby bridge never escalates startup silence')

// ── SE8: a delivered self echo clears an existing failure episode ──
const recovered = presenceSelfEchoObservation({
  tracking: true,
  subscribedAt: now - 200_000,
  syncSeenAt: now - 1_000,
  present: true,
  missingSince: now - 150_000,
  now,
})
ok(recovered.verdict === 'ok' && recovered.missingSince === 0, 'SE8 delivered self echo clears startup/reconnect failure state')

// ── SE9: a channel failure invalidates cached self-presence from the old generation ──
let evidence = reducePresenceChannelEvidence({}, 'SUBSCRIBED', now - 10_000)
evidence = reducePresenceChannelEvidence(evidence, 'sync', now - 9_000)
evidence = reducePresenceChannelEvidence(evidence, 'CHANNEL_ERROR', now - 1_000)
evidence = reducePresenceChannelEvidence(evidence, 'CHANNEL_ERROR', now)
evidence = reducePresenceChannelEvidence(evidence, 'SUBSCRIBED', now)
const staleLocalSelf = presenceSelfEchoObservation({
  tracking: true,
  subscribedAt: evidence.subscribedAt,
  syncSeenAt: evidence.syncSeenAt,
  present: true,
  missingSince: 0,
  now,
})
ok(evidence.syncSeenAt === 0 && staleLocalSelf.missingSince === now - 1_000,
  'SE9 channel error invalidates cached self presence and retry noise cannot postpone recovery')

// ── SE10: full connectivity loss waits in-process instead of respawn-looping ──
ok(presenceRecoveryEligible({ claimHeld: true, lastClaimOkAt: now - 39_999, now }),
  'SE10 fresh HTTP claim permits Realtime recovery')
ok(!presenceRecoveryEligible({ claimHeld: true, lastClaimOkAt: now - 40_000, now }) &&
   !presenceRecoveryEligible({ claimHeld: false, lastClaimOkAt: now, now }),
  'SE10 stale/absent HTTP claim suppresses pointless service respawns')

// ── SE11: initial channel failure/timeout never wedges account startup forever ──
{
  let callback = null
  let timeout = null
  const channel = { subscribe: (cb) => { callback = cb } }
  const statuses = []
  const pending = subscribeWithoutStartupDeadlock(channel, (status) => statuses.push(status), {
    timeoutMs: 10,
    setTimer: (fn) => { timeout = fn; return 1 },
    clearTimer: () => { timeout = null },
  })
  callback('CHANNEL_ERROR')
  const result = await pending
  callback('SUBSCRIBED')
  ok(!result.connected && result.status === 'CHANNEL_ERROR' && statuses.join(',') === 'CHANNEL_ERROR,SUBSCRIBED' && timeout === null,
    'SE11 account startup settles on channel failure while retaining later reconnect callbacks')
}

// ── SE12: repeated recovery uses capped exponential backoff ──
ok(recoveryBackoffMs(0) === 20_000 && recoveryBackoffMs(1) === 40_000 &&
   recoveryBackoffMs(4) === 300_000 && recoveryBackoffMs(99) === 300_000,
  'SE12 recovery retries back off exponentially and cap at five minutes')

// ── SE13: presence respawn budget (2026-10-13 Supabase presence incident) ──
// A server-side presence outage made every track time out; exit(1) every ~150s tore
// down all rooms and re-joined every channel. One respawn per window, then hold.
{
  const T = 10_000_000, MIN = 60_000
  ok(presenceRespawnAllowed({ history: [], now: T }) === true, 'SE13a first presence respawn is allowed')
  ok(presenceRespawnAllowed({ history: [T - 3 * MIN], now: T }) === false, 'SE13b a respawn 3 min ago blocks the next (hold in-process)')
  ok(presenceRespawnAllowed({ history: [T - 21 * MIN], now: T }) === true, 'SE13c a respawn older than the 20 min window no longer blocks')
  ok(presenceRespawnAllowed({ history: [T - 20 * MIN], now: T }) === true, 'SE13d window boundary is exclusive (exactly 20 min ago is outside)')
  ok(presenceRespawnAllowed({ history: [T + 5 * MIN, 'x', null], now: T }) === true, 'SE13e future/garbage timestamps (clock skew, corrupt file) never block')
  ok(presenceRespawnAllowed({ history: null, now: T }) === true, 'SE13f missing history file allows a respawn')
  // The incident replay: respawn verdicts every ~150s for an hour → exactly one exit.
  const hist = []; let exits = 0
  for (let t = T; t < T + 60 * MIN; t += 150_000) if (presenceRespawnAllowed({ history: hist, now: t })) { hist.push(t); exits++ }
  ok(exits === 3, `SE13g an hour of back-to-back respawn verdicts exits ${exits}× (≤3, one per window), not 24×`)
}

// ── SE14: a running agent holds the respawn, for a bounded time (2026-12-30) ──
{
  const MIN = 60_000
  ok(presenceRespawnHeld({ missingMs: 150_000, agentActive: true }) === true, 'SE14a a respawn waits while an agent works')
  ok(presenceRespawnHeld({ missingMs: 150_000, agentActive: false }) === false, 'SE14b idle rooms respawn as before')
  ok(presenceRespawnHeld({ missingMs: 30 * MIN, agentActive: true }) === false, 'SE14c the hold ends after 30 minutes')
  const src = fs.readFileSync(new URL('./account.mjs', import.meta.url), 'utf8')
  const respawn = src.slice(src.indexOf("verdict === 'respawn'"), src.indexOf("presenceWatch.unref"))
  ok(respawn.indexOf('presenceRespawnHeld(') > 0 && respawn.indexOf('presenceRespawnHeld(') < respawn.indexOf('process.exit(1)'), 'SE14d the supervisor asks before it exits')
}

try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* noop */ }
console.log(failures ? `\nVIOLATED — ${failures} check(s) failed` : '\nHELD — presence self-echo watchdog trigger intact')
process.exit(failures ? 1 : 0)
