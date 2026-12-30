/* account.mjs — account-mode bridge (Phase 1).
   One `npx thinkpool-pair` per ACCOUNT instead of per room:
     login   — link this device to your thinkpool account (realtime handoff).
     bind    — map a room code → a working directory on THIS machine.
     account — discover your code sessions and serve each one (a headless child
               bridge per room, run in its bound directory). Reuses the proven
               single-room bridge verbatim; the supervisor only adds discovery.
   Spec: docs/specs/2026-06-16-account-bridge.md */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import fs from 'node:fs'
import { createClient } from '@supabase/supabase-js'
import os from 'node:os'
import { saveAuth, loadAuth, hasSavedAccountLogin, loadDirs, bindDir, loadServed, rememberServed, loadDefaultDir, saveDefaultDir, claudeRecentProjectDir } from './auth-store.mjs'
import { describeUpdateStatus, isSafeToRestart, updateRecentlyFailed } from './update-gate.mjs'
import { makeThrottledTrack, presenceRecoveryEligible, presenceRespawnAllowed, presenceRespawnHeld, presenceSelfEchoObservation, recoveryBackoffMs, reducePresenceChannelEvidence, subscribeWithoutStartupDeadlock } from './presence.mjs'
import { publicKeyB64, announceProviders, listProviders, addProvider, addProviderModel, removeProvider, unseal } from './providers.mjs'
import { supervisorServes, supervisorRoomsToStop } from './serve-consent.mjs'
import { resolveServeDir } from './serve-dir.mjs'
import { pairKeyFor, pairTopic, CROSSROOM_BUS } from './cross-terminal.mjs'
import { installedAgentCommands } from './agent-detect.mjs'
import { agentVisibilityStates, setAgentPickerVisibility } from './agent-visibility.mjs'
import { createProviderUsageReader, answerUsageRequest, readClaudeUsageLive, storeClaudeSnapshotIfNewer } from './provider-usage.mjs'
import { hostMemoryAdmission } from './host-memory.mjs'
import { HostCapacityAuthority } from './host-capacity.mjs'
import { createPairBusBroker, mergePairRoomRoster, pairBusStatusFromRealtime, PAIR_BUS_STATUS, reachesLocalRoom, SHARED_ROOMS_ONLY_NOTE } from './pair-bus.mjs'
import { readCloudSessionTranscript } from './cloud-session-transcript.mjs'
import { clearSupervisorReady, supervisorPresenceEchoed, writeSupervisorReady } from './supervisor-ready.mjs'
import { PAIR_CLI, pairCli } from './command-guidance.mjs'
import { syncRealtimeAuth } from './design-edit.mjs'
import { publicAccountPresence } from './account-presence.mjs'
import { crossRotationLock } from './rotation-lock.mjs'
import { createRoomSupabaseClient, recycleRealtime } from './realtime-auth.mjs'
import { loadOrCreateBridgeId, bridgeLabel } from './bridge-identity.mjs'

const VERSION = (() => { try { return JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version } catch { return null } })()

const BRIDGE = fileURLToPath(new URL('./bridge.mjs', import.meta.url))

// Startup can spend several seconds waiting on the cross-process refresh lock or
// backing off after a transient auth failure. Those sleeps are intentionally unref'd
// once the supervisor is running, but before Realtime + the 15s tick exist they leave
// an unresolved top-level await as Node's only work; Node 22 exits 13 with
// "Detected unsettled top-level await". Hold one referenced timer only for bootstrap,
// then release it as soon as the supervisor's real lifetime interval exists.
export function createStartupAnchor({ set = setInterval, clear = clearInterval } = {}) {
  const timer = set(() => {}, 60_000)
  let released = false
  return () => {
    if (released) return
    released = true
    clear(timer)
  }
}

// ── single-instance lock ────────────────────────────────────────────────────
// Two account supervisors on one machine share ONE ~/.thinkpool-pair/auth.json
// refresh token and race its rotation — which on 2026-06-17 deleted a live Pro
// login mid-session. The account supervisor is single-instance by nature; this
// pidfile lock refuses a second one. Acquired BEFORE auth so two can't both hit
// the refresh path. Exported for the test harness.
const LOCK = path.join(os.homedir(), '.thinkpool-pair', 'account.lock')

// True if `pid` is a live process (EPERM = exists but not ours; ESRCH = gone).
function pidAlive(pid) {
  if (!pid || pid === process.pid) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

// Returns true only if we demonstrably hold the lock. A stale lock (holder dead /
// garbage / ours) is taken over. Filesystem errors fail CLOSED: serving without a
// lock can start a second bridge, and duplicate bridges can race terminal reconcile
// and delete room history. A temporarily unmanageable lock is safer than that.
export function acquireSingleton(lockPath = LOCK) {
  try { fs.mkdirSync(path.dirname(lockPath), { recursive: true }) } catch { return false }
  for (let i = 0; i < 3; i++) {
    try {
      const fd = fs.openSync(lockPath, 'wx')        // atomic create-exclusive
      fs.writeSync(fd, String(process.pid)); fs.closeSync(fd)
      return true
    } catch (e) {
      if (e.code !== 'EEXIST') return false          // cannot prove ownership → refuse to serve
      let pid = 0
      try { pid = parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10) || 0 } catch { return false }
      if (pidAlive(pid)) return false                // a live supervisor owns it → refuse
      try { fs.rmSync(lockPath, { force: true }) } catch { return false }  // stale but unmanageable
    }
  }
  return false
}

// Release only if WE own it (don't unlink a lock another instance took over).
export function releaseSingleton(lockPath = LOCK) {
  try { if ((parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10) || 0) === process.pid) fs.rmSync(lockPath, { force: true }) } catch { /* noop */ }
}

// ── machine-wide single-bridge lock ─────────────────────────────────────────
// The SAME pidfile is now the machine-wide "one live bridge" lock, not just the
// account-supervisor guard: a standalone `npx thinkpool-pair <ROOM>` takes it too
// (see bridge.mjs, post-`--supervise`). Two bridges serving one room race its
// terminal reconcile, which reaps + CASCADE-deletes terminal history (the XE3IQ
// "flat search" loss, 2026-06-25). Account mode and standalone room mode share
// this lock; an account-spawned room child skips it because its parent
// supervisor already holds it. Wrappers so bridge.mjs need not know the path.
export function acquireMachineLock(lockPath = LOCK) { return acquireSingleton(lockPath) }
export function releaseMachineLock(lockPath = LOCK) { return releaseSingleton(lockPath) }

// A served bridge process must hold the machine lock UNLESS it's a room child the
// account supervisor spawned (THINKPOOL_PAIR_ACCOUNT_CHILD=1) — the parent holds
// it, and a child fighting its parent for the lock would refuse itself and break
// account mode. Pure (env in) so the policy is unit-testable.
export function shouldHoldMachineLock(env = process.env) {
  return env.THINKPOOL_PAIR_ACCOUNT_CHILD !== '1'
}

// ── login: OAuth-style DEVICE-CODE flow (hardened) ──────────────────────────
// The bridge asks Postgres (start_device_code) for a secret device_code + a short
// human user_code, prints the user_code + URL, then POLLS claim_device_code with
// the secret until the signed-in web has approved (approve_device_code stores the
// browser's session). The session is delivered only over authenticated TLS RPCs
// + a single-use secret — never broadcast on a public channel.
export async function runLogin(SUPABASE_URL, SUPABASE_ANON, WEB_BASE) {
  const sb = createClient(SUPABASE_URL, SUPABASE_ANON, { auth: { persistSession: false } })
  const { data, error } = await sb.rpc('start_device_code')
  const row = Array.isArray(data) ? data[0] : data
  if (error || !row?.device_code) { process.stderr.write(`\n  ✗ couldn't start login: ${error?.message || 'no response'}\n`); process.exit(1) }
  const { device_code, user_code } = row
  const url = `${WEB_BASE}/code/link?c=${encodeURIComponent(user_code)}`
  process.stderr.write(`\n  ◆ Link this device to your thinkpool account.\n    Open (signed in) and approve:\n\n    ${url}\n\n    code:  ${user_code}\n\n  Waiting…\n`)
  const started = Date.now()
  const poll = async () => {
    if (Date.now() - started > 5 * 60 * 1000) { process.stderr.write(`\n  ◇ link timed out — run \`${pairCli('login')}\` again.\n`); process.exit(1) }
    try {
      // A discarded `error` costs one tick — the loop retries in a second, and a
      // permanent failure still lands on the "link timed out" branch above rather than
      // hanging. Nothing is persisted here, so nothing can be silently lost.
      // fail-open-ok: read-only poll; a lost tick retries, and permanent failure times out loudly
      const { data: r } = await sb.rpc('claim_device_code', { p_device_code: device_code })
      if (r?.status === 'approved' && r.session?.refresh_token) {
        saveAuth(r.session)
        process.stderr.write(`\n  ◆ linked as ${r.session.email || 'your account'}. You can close the browser tab.\n    Now run:  ${PAIR_CLI}\n`)
        process.exit(0)
      }
      if (r?.status === 'expired' || r?.status === 'not_found') { process.stderr.write(`\n  ◇ link expired — run \`${pairCli('login')}\` again.\n`); process.exit(1) }
    } catch { /* transient — keep polling */ }
    setTimeout(poll, 3000)
  }
  poll()
  await new Promise(() => {})
}

// A promise that resolves after ms, never keeping the loop alive on its own.
const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.() })

// Reject a promise if it doesn't settle within ms — so a wedged realtime socket can't
// freeze a Supabase call (and the tick that awaits it) forever (the 2026-07-08 wedge:
// a tick hung on a half-open socket, the re-entrancy guard stuck true, the claim
// heartbeat stopped, and the bridge stood by against its own 564s-stale row).
export function withTimeout(promise, ms, label = 'op') {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms); t.unref?.()
    Promise.resolve(promise).then((v) => { clearTimeout(t); resolve(v) }, (e) => { clearTimeout(t); reject(e) })
  })
}

// Decode a JWT's `exp` (unix seconds) WITHOUT verifying — used only to decide whether the
// saved access token is fresh enough to skip a refresh. 0 on any parse failure (→ refresh).
function jwtExpSeconds(token) {
  try {
    const seg = String(token).split('.')[1]
    const json = Buffer.from(seg.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
    const exp = JSON.parse(json)?.exp
    return typeof exp === 'number' ? exp : 0
  } catch { return 0 }
}

// F1 predicate (pure, testable): is the saved access token still worth adopting WITHOUT a
// refresh? True iff we have an access token whose expiry (from the persisted expires_at, or
// decoded from the JWT) is more than marginSec ahead of now. Skipping the refresh here is
// one fewer rotation → one fewer race window / mid-rotation brick.
export function savedTokenStillValid(saved, nowSec = Math.floor(Date.now() / 1000), marginSec = 300) {
  if (!saved?.access_token) return false
  const expSec = saved.expires_at || jwtExpSeconds(saved.access_token)
  return !!expSec && (expSec - nowSec) > marginSec
}

// ── cross-process refresh serialization (F3) ────────────────────────────────
// Two bridges refreshing ONE refresh token outside Supabase's short reuse window makes
// Supabase revoke the entire token FAMILY — every future refresh then fails permanently
// until a fresh login. A short-lived lock file serializes the actual network refresh
// across processes. Reclaim an old lock only when its holder is no longer alive.
// Filesystem errors defer refresh instead of permitting an unprotected rotation.
// Exported for the test harness.
const REFRESH_LOCK = path.join(os.homedir(), '.thinkpool-pair', 'refresh.lock')
// Recent presence-watchdog respawn timestamps. Survives the exit(1) it guards so the next
// supervisor can tell "a respawn already failed to fix this" (presenceRespawnAllowed).
const PRESENCE_RESPAWNS = path.join(os.homedir(), '.thinkpool-pair', 'presence-respawns.json')
const readPresenceRespawns = () => { try { const v = JSON.parse(fs.readFileSync(PRESENCE_RESPAWNS, 'utf8')); return Array.isArray(v) ? v : [] } catch { return [] } }
const recordPresenceRespawn = (now) => { try { fs.writeFileSync(PRESENCE_RESPAWNS, JSON.stringify([...readPresenceRespawns().filter((t) => now - t < 24 * 3600_000), now].slice(-20))) } catch { /* best-effort: a lost record allows one extra respawn */ } }
export function acquireRefreshLock(lockPath = REFRESH_LOCK, staleMs = 30_000) {
  try { fs.mkdirSync(path.dirname(lockPath), { recursive: true }) } catch { /* noop */ }
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(lockPath, 'wx')   // atomic create-exclusive
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() })); fs.closeSync(fd)
      return true
    } catch (e) {
      if (e.code !== 'EEXIST') return false      // cannot serialize safely; retry later
      let age = Infinity
      try { age = Date.now() - (JSON.parse(fs.readFileSync(lockPath, 'utf8'))?.at || 0) } catch { try { age = Date.now() - fs.statSync(lockPath).mtimeMs } catch { return false } }
      // Slow network requests can outlive the TTL. Never steal from a live
      // process, or two refreshes can revoke the entire saved token family.
      try {
        const { pid } = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
        if (Number.isInteger(pid) && pid > 0) {
          try { process.kill(pid, 0); return false } catch (err) { if (err.code !== 'ESRCH') return false }
        }
      } catch { /* incomplete lock keeps the normal stale-file grace period */ }
      if (age < staleMs) return false            // a live refresh holds it → back off
      try { fs.rmSync(lockPath, { force: true }) } catch { return false }  // stale → drop + retry
    }
  }
  return false
}
export function releaseRefreshLock(lockPath = REFRESH_LOCK) {
  try {
    if (JSON.parse(fs.readFileSync(lockPath, 'utf8'))?.pid === process.pid) fs.rmSync(lockPath, { force: true })
  } catch { /* no owned lock to release */ }
}

// setSession may rotate after any await if a laptop suspends or its clock moves.
// Every caller must hold the refresh locks and persist any replacement it returns.
async function adoptSavedSession(sb, saved) {
  if (!saved?.refresh_token || !savedTokenStillValid(saved, Math.floor(Date.now() / 1000), 30)) return null
  const jwtExp = jwtExpSeconds(saved.access_token)
  if (jwtExp && jwtExp - Date.now() / 1000 <= 30) return null
  const { data, error } = await sb.auth.setSession({ access_token: saved.access_token, refresh_token: saved.refresh_token })
  return error ? { session: null, error } : { session: data?.session || null }
}

// A failed disk write must not discard a successful rotation or cause another
// rotation on the next tick. Keep it on this client until saved, or until a
// disconnect/new login supersedes the disk credentials it came from.
const pendingAuthWrites = new WeakMap()

// All SDK session changes, including adoption, run under the refresh locks.
// deps are injectable so fault tests never touch the user's credential store.
export async function refreshAccountSession(sb, holdRefreshToken, deps = {}) {
  const { load = loadAuth, save = saveAuth, acquire = acquireRefreshLock, release = releaseRefreshLock, wait = sleep, crossLock = null, preferSaved = false } = deps
  if (!load()?.refresh_token) { pendingAuthWrites.delete(sb); return null }
  let crossHeld = false, locked = false, result = null, resultToken = null
  const tryAcquire = async () => {
    if (crossLock && !crossHeld) {
      let okCross = true
      try { okCross = await crossLock.acquire() } catch { okCross = true }
      if (okCross === false) return false
      crossHeld = true
    }
    return acquire()
  }
  const persist = (session, sourceToken, adopted = false) => {
    try {
      save(session)
      pendingAuthWrites.delete(sb)
      resultToken = session.refresh_token
      return { session, adopted }
    } catch (persistenceError) {
      pendingAuthWrites.set(sb, { session, sourceToken, adopted })
      resultToken = sourceToken
      return { session, adopted, persistenceError }
    }
  }
  try {
    locked = await tryAcquire()
    for (let i = 0; !locked && i < 20; i++) {
      await wait(250)
      locked = await tryAcquire()
    }
    if (!locked) return null
    const saved = load()
    if (!saved?.refresh_token) { pendingAuthWrites.delete(sb); return null }
    resultToken = saved.refresh_token
    const pending = pendingAuthWrites.get(sb)
    if (pending && pending.sourceToken === saved.refresh_token) {
      result = persist(pending.session, pending.sourceToken, pending.adopted)
    } else {
      pendingAuthWrites.delete(sb)
      let restored = null
      if (saved.refresh_token !== holdRefreshToken || (preferSaved && savedTokenStillValid(saved))) {
        restored = await adoptSavedSession(sb, saved)
      }
      const adopted = !!restored?.session && restored.session.refresh_token === saved.refresh_token
      if (!restored?.session && (!restored?.error || ['bad_jwt', 'invalid_jwt'].includes(restored.error.code))) {
        const { data, error } = await sb.auth.refreshSession({ refresh_token: saved.refresh_token })
        restored = { session: data?.session || null, error }
      }
      // Disconnect/new login wins over every in-flight response, including adoption.
      if (load()?.refresh_token !== saved.refresh_token) return null
      if (!restored.session) result = { session: null, error: restored.error || null, failedRefreshToken: saved.refresh_token }
      else {
        // A refresh can return the same active refresh token during recovery.
        // Persist its access/expiry, and keep metadata-only adoption distinct
        // from a rotation even if the SDK corrects the saved expiry.
        const changed = restored.session.access_token !== saved.access_token || restored.session.expires_at !== saved.expires_at || saved.reconnect_required
        result = !adopted || changed
          ? persist(restored.session, saved.refresh_token, adopted)
          : { session: restored.session, adopted: true }
      }
    }
  } catch (error) {
    result = { session: null, error, failedRefreshToken: resultToken }
  } finally {
    if (crossHeld) { try { await crossLock?.release?.() } catch { /* release is best-effort */ } }
    if (locked) release()
  }
  // An awaited lease release is another race boundary. Never return an old
  // failure or session after a new login/disconnect lands during that await.
  return load()?.refresh_token === resultToken ? result : null
}

// Supabase documents these as terminal session/refresh-token states. They require a
// fresh device-code login; request timeouts, rate limits and 5xx errors remain retryable.
export const ACCOUNT_RECONNECT_ERROR_CODES = new Set([
  'refresh_token_not_found',
  'refresh_token_already_used',
  'session_not_found',
])

export function accountRefreshNeedsReconnect(error) {
  return ACCOUNT_RECONNECT_ERROR_CODES.has(String(error?.code || ''))
}

// Exchange the stored credentials for a live session + authed client.
// opts.crossLockFor(sb) optionally supplies the cross-machine rotation lease
// (rotation-lock.mjs) built around the caller's stable bridge identity.
export async function authedClient(SUPABASE_URL, SUPABASE_ANON, { crossLockFor, ...deps } = {}) {
  const load = deps.load || loadAuth
  const a = load()
  if (!hasSavedAccountLogin(a)) return null
  // autoRefreshToken:false disables the SDK timer, NOT the implicit refresh in
  // getSession() used by REST and Realtime. Never give those transports a refresh
  // token. Only the dedicated client below may renew/adopt, under our locks.
  let accessToken = a.access_token || null
  const setAccessToken = token => { accessToken = token || null }
  const sb = createRoomSupabaseClient(createClient, {
    supabaseUrl: SUPABASE_URL, anonKey: SUPABASE_ANON,
    getAccessToken: () => accessToken,
  })
  const freshAuth = () => createClient(SUPABASE_URL, SUPABASE_ANON, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  }).auth
  // Even refreshSession(explicitToken) first loads/refreshes the SDK's cached
  // session. A fresh Auth instance per operation prevents a hidden first rotation
  // followed by reuse of the explicit old token. Keep this wrapper stable so a
  // failed disk write still retains its pending session in pendingAuthWrites.
  const refreshClient = { auth: {
    setSession: pair => freshAuth().setSession(pair),
    refreshSession: pair => freshAuth().refreshSession(pair),
  } }
  // Even a fresh startup adoption can rotate across suspension, so use the
  // same locked/persisted path. Legacy reconnect flags are advisory only.
  const r = await refreshAccountSession(refreshClient, a.refresh_token, { ...deps, preferSaved: true, ...(crossLockFor ? { crossLock: crossLockFor(sb) } : {}) })
  if (!r?.session) {
    if (accountRefreshNeedsReconnect(r?.error)) {
      if (load()?.refresh_token === r.failedRefreshToken) return { reconnectRequired: true, errorCode: r.error.code }
    }
    return null
  }
  setAccessToken(r.session.access_token)
  return { sb, refreshClient, setAccessToken, session: r.session }
}

// F2: startup refresh can fail transiently (offline, a sibling mid-rotation, a wedged
// socket). Retry IN-PROCESS with backoff — NEVER exit(1), because launchd KeepAlive would
// respawn us within seconds and each respawn hammers the refresh path (the 16× crash
// storm). authedClient re-reads auth.json every attempt, so a re-mint or a sibling's
// rotation is picked up on the next try. Returns null ONLY when there is no saved login
// at all (genuinely not linked) — the caller then stands down CLEANLY (exit 0, no respawn).
// Deps injectable for the test harness.
export async function authedClientWithRetry(SUPABASE_URL, SUPABASE_ANON, opts = {}) {
  const { attempt = authedClient, load = loadAuth, wait = sleep, onRetry = null, maxAttempts = Infinity, baseMs = 15_000, capMs = 300_000, crossLockFor = null } = opts
  let delay = baseMs
  for (let n = 1; n <= maxAttempts; n++) {
    const a = await attempt(SUPABASE_URL, SUPABASE_ANON, { crossLockFor })
    if (a?.reconnectRequired) return a
    if (a) return a
    if (!load()?.refresh_token) return null   // not linked — caller says `login`, exits 0
    if (n >= maxAttempts) break
    onRetry?.(delay, n)
    await wait(delay)
    delay = Math.min(delay * 2, capMs)
  }
  return null
}

// Pure predicate (2026-07-08): the claim/heartbeat loop is "wedged" when no successful
// claim has landed in ≥ quietMsThreshold (default 40s = ~2 missed 15s ticks). Extracted so
// the watchdog's trigger is unit-testable without a live socket.
export function claimLoopWedged({ lastClaimOkAt, now, quietMsThreshold = 40_000 }) {
  return (now - lastClaimOkAt) >= quietMsThreshold
}

// ── keep the account JWT fresh (presence keepalive) ─────────────────────────
// The account supervisor authenticates its realtime PRESENCE connection with the
// account access token. Supabase Realtime enforces the JWT `exp` (~1h): once it
// lapses the server deauths the socket, presence vanishes, and the dashboard
// flips to "No bridge connected" — while sessions keep running, because the room
// children are SEPARATE anon-keyed processes. The supervisor used to refresh the
// token exactly once at startup (autoRefreshToken:false), so presence silently
// died ~1h in and never came back until a restart. This refreshes BEFORE expiry,
// pushes the new token to the realtime socket (setAuth) so it never drops, and
// re-announces presence. onRefreshed persists the rotated refresh token + re-tracks.
// Returns { cancel } and exposes _tick for the deterministic test harness.
//   skewMs  — refresh this far ahead of expiry (default 90s)
//   forceMs — fixed interval override (test hook: TP_TOKEN_REFRESH_FORCE_MS)
//   retryMs — backoff after a transient failure (offline / rotation race)
export function scheduleTokenRefresh({ sb, refreshClient = sb, setAccessToken = () => {}, session, onRefreshed, onReconnectRequired, skewMs = 90_000, forceMs = 0, retryMs = 30_000, refresh = refreshAccountSession, crossLock = null }) {
  let timer = null
  let cur = session
  let cancelled = false
  let reconnectRequired = false
  const arm = (delay) => {
    if (cancelled) return
    clearTimeout(timer)
    timer = setTimeout(tick, Math.max(1_000, delay))
    if (timer?.unref) timer.unref()
  }
  // expires_at is unix SECONDS; fall back to a 1h horizon if absent.
  const nextDelay = () => {
    if (forceMs) return forceMs
    const expMs = cur?.expires_at ? cur.expires_at * 1000 : Date.now() + 3600_000
    return Math.max(30_000, expMs - Date.now() - skewMs)
  }
  async function tick() {
    if (cancelled) return
    try {
      // Serialized refresh (F3): re-reads auth.json and adopts a sibling's rotated pair
      // instead of blindly refreshing with our in-memory `cur.refresh_token` — the old
      // tick retried with a stale token it held and could lose the family to a race.
      // crossLock (cross-bridge P1) extends the serialization across machines.
      const r = await refresh(refreshClient, cur.refresh_token, crossLock ? { crossLock } : undefined)
      if (!r?.session) {
        if (accountRefreshNeedsReconnect(r?.error)) {
          if (!reconnectRequired) {
            reconnectRequired = true
            try { await onReconnectRequired?.(r.error, r.failedRefreshToken) } catch { /* reporting is best-effort; retry still owns recovery */ }
          }
        }
        throw r?.error || new Error('no session')
      }
      cur = r.session
      // Update the callback authority before any REST request or socket sync.
      setAccessToken(cur.access_token)
      // Hand the fresh token to the live realtime socket so the presence
      // connection stays authed across the swap (no drop, no rejoin needed).
      try { await sb.realtime?.setAuth?.(cur.access_token) } catch { /* next heartbeat retries socket auth */ }
      reconnectRequired = false
      try { await onRefreshed?.(cur) } catch { /* noop */ }
      if (r.persistenceError) process.stderr.write('\n  ◇ Account credentials could not be saved; retrying persistence.\n')
      arm(r.persistenceError ? retryMs : nextDelay())
    } catch {
      // Transient (offline, or a refresh-token rotation race with another login).
      // Retry soon; NEVER crash the bridge and NEVER clearAuth (see runAccount).
      arm(retryMs)
    }
  }
  arm(pendingAuthWrites.has(refreshClient) ? retryMs : nextDelay())
  // On-demand refresh for a token the server has started rejecting while the
  // session itself is still good: two-factor turned on for this account makes
  // the database refuse an aal1 access token, but this device's session was
  // made aal2 at link/enrollment time, so a refresh yields an accepted token.
  // Backoff (30s → 15min) keeps a session that stays rejected from rotating
  // refresh tokens in a loop; a successful refresh resets it.
  let lastForcedAt = 0
  let forcedGapMs = 30_000
  const refreshNow = (reason = '') => {
    if (cancelled) return false
    const now = Date.now()
    if (now - lastForcedAt < forcedGapMs) return false
    lastForcedAt = now
    forcedGapMs = Math.min(forcedGapMs * 2, 15 * 60_000)
    if (reason) process.stderr.write(`\n  ◇ refreshing the account login now (${reason}).\n`)
    arm(0)
    return true
  }
  const resetForcedBackoff = () => { forcedGapMs = 30_000 }
  return { cancel: () => { cancelled = true; clearTimeout(timer) }, _tick: tick, refreshNow, resetForcedBackoff }
}

// PostgREST answers 403 + hint 'mfa_required' (public.tp_pre_request) when the
// account has two-factor on and the presented access token is not aal2.
export function isMfaRequiredError(error) {
  if (!error) return false
  const hint = String(error.hint || '')
  const message = String(error.message || '')
  return hint === 'mfa_required' || /two-factor verification required/i.test(message)
}

export function runBind(room, dir) {
  const r = (room || '').toUpperCase().trim()
  if (!r) { console.error(`usage: ${pairCli('bind', '<ROOM>', '<directory>')}`); process.exit(1) }
  const abs = path.resolve(dir || '.')
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) { console.error(`✗ not a directory: ${abs}`); process.exit(1) }
  bindDir(r, abs)
  console.error(`✓ bound ${r} → ${abs}\n  Run \`${PAIR_CLI}\` (or restart it) to serve this room.`)
  process.exit(0)
}

// The usage-req handler used inside runAccount, exported so the live RPC can be
// exercised end to end without booting a Supabase client. It answers only when
// payload.bridgeId matches this bridge generation.
export function createUsageRpcHandler({ ownBridgeId, readUsage }) {
  return async (payload, reply) => {
    const answer = await answerUsageRequest({ ownBridgeId, payload, readUsage })
    if (answer) reply('usage-res', answer)
  }
}

// ── account supervisor: a headless child bridge per bound room, in its dir ──
export async function runAccount(SUPABASE_URL, SUPABASE_ANON) {
  if (!acquireSingleton()) {
    console.error(`\n  ◇ An account bridge is already running on this machine\n    (~/.thinkpool-pair/account.lock). Not starting a second — two would race\n    your saved login. Stop the other one first, or share a single room with\n    \`${pairCli('<ROOM>')}\`.\n`)
    process.exit(0)
  }
  // We own account.lock now, so any previous readiness receipt is stale. A fresh
  // receipt is written only after the first reconciliation tick AND a server-side
  // presence self-echo prove that this exact supervisor finished bootstrapping.
  clearSupervisorReady()
  const releaseStartupAnchor = createStartupAnchor()
  // TWO identities, two lifetimes (cross-bridge P1/P2):
  //   MACHINE_ID — stable per machine (bridge-identity.mjs). Claims, rotation-lease
  //     holder, auth-state reports, the child env. A restart KEEPS the machine's
  //     rows (claim_bridge re-affirms without a 50s takeover gap).
  //   BRIDGE_ID — fresh per PROCESS (boot generation). Presence + readiness only:
  //     supervisorPresenceEchoed matches a boot id inside echoed presence metas
  //     precisely because presence keyed by hostname outlives a crashed process —
  //     a stable id there would let a restart certify against the PREVIOUS
  //     process's stale presence (test-auto-update C7).
  const MACHINE_ID = loadOrCreateBridgeId()
  const BRIDGE_ID = randomUUID()
  const rotationCrossLockFor = (sb) => crossRotationLock(sb, MACHINE_ID)
  // F2: NEVER exit(1) on a refresh failure. The old code exited 1 here, and launchd
  // KeepAlive respawned us within seconds → refresh again → the 16× crash storm (and,
  // worse, hammering the refresh path burns rotations and can revoke the token family).
  // Instead retry IN-PROCESS with backoff, re-reading auth.json each time so a headless
  // re-mint or a sibling's rotation is picked up without a restart. Do NOT delete
  // auth.json — a transient failure must never wipe a still-valid login (2026-06-17).
  const auth = await authedClientWithRetry(SUPABASE_URL, SUPABASE_ANON, {
    crossLockFor: rotationCrossLockFor,
    onRetry: (delay) => process.stderr.write(`\n  ◇ Couldn't refresh your account session yet (offline, or another bridge is mid-rotation) — retrying in ${Math.round(delay / 1000)}s. Saved login left in place.\n`),
  })
  if (!auth) {
    releaseSingleton()
    // Reached ONLY when there is no saved login at all (not linked). Stand down CLEANLY
    // with exit 0: launchd KeepAlive has SuccessfulExit=false, so exit 0 is NOT respawned
    // — no crash storm for the "never logged in" case. The user links with `login`.
    console.error(`\n  ◇ Not linked to a thinkpool account on this machine.\n    Link it:  ${pairCli('login')}\n`)
    process.exit(0)
  }
  if (auth.reconnectRequired) {
    releaseStartupAnchor()
    releaseSingleton()
    console.error(`\n  ◇ This bridge lost its thinkpool account link (${auth.errorCode}).\n    Reconnect it:  npx thinkpool-pair@latest login\n`)
    process.exit(0)
  }
  const { sb, refreshClient, setAccessToken, session } = auth
  const email = session.user?.email || 'your account'
  // Current owner JWT, handed to each room-bridge child for authed web writes
  // (code-mockup, whip L16). Refreshed below; pushed to live children on rotation.
  let currentAccessToken = session.access_token || null

  // No plan-refusal here (Contract C-CODE-2′, spec 2026-06-25-code-free-launch).
  // /code is now a metered free tier, not Pro-only: a free account can legitimately
  // own sessions (within its monthly quota, or during the launch window). The cost
  // brake moved to session CREATION — start_code_session enforces the quota/window
  // server-side, so a row exists iff the owner was entitled to create it. The bridge
  // therefore serves whatever sessions the account legitimately owns (owner-only
  // discovery below, line ~349, still bounds it to the account's OWN rooms). Inference
  // runs on this machine's own Claude login regardless of plan, so hosting costs
  // thinkpool nothing; there's no cost reason to refuse a free host.

  const DEFAULT_DIR = process.cwd()   // unbound sessions auto-serve here; `bind` overrides per session
  // Ground truth for "am I the managed service": ask the service manager, not the
  // THINKPOOL_PAIR_AUTOUPDATE env proxy. Since pinned installs became the default,
  // the plist/unit sets AUTOUPDATE only when --auto-update was passed — the env var
  // now means "track @latest", NOT "I'm the service". Testing the env alone made a
  // pinned managed service (a) announce service:false → dashboard says "foreground",
  // and (b) skip the uninstall on a dashboard Kill → launchd respawns the "killed"
  // bridge ~2s later (the 2026-06-18 zombie-toggle, reintroduced by pinning).
  let isManagedService = false
  try { const svc = await import('./service.mjs'); isManagedService = svc.serviceActive(null) } catch { /* not installed */ }
  const runsAsService = () => process.env.THINKPOOL_PAIR_AUTOUPDATE === '1' || isManagedService
  const svcHint = process.env.THINKPOOL_PAIR_AUTOUPDATE === '1'
    ? '    (auto-updating background service — survives reboot, tracks @latest)\n'
    : isManagedService
      ? '    (background service — survives reboot, restarts on crash, pinned to this version)\n'
      : `    (run hands-off + auto-updating: ${pairCli('install-service')})\n`
  const _effDefault = loadDefaultDir() || claudeRecentProjectDir() || DEFAULT_DIR
  process.stderr.write(`\n  ◆ thinkpool-pair — account mode · ${email}\n    New rooms auto-serve from ${_effDefault}${loadDefaultDir() ? ' (your default)' : (claudeRecentProjectDir() ? ' (your most-recent Claude Code project)' : '')}\n    (change it: ${pairCli('set-default-dir', '<dir>')}  ·  one room: ${pairCli('bind', '<code>', '<dir>')})\n${svcHint}`)

  const children = new Map()   // room -> child process
  // One host-wide safety pool for every live lane in every served room. Plan
  // allowances are checked by each room bridge; this authority counts parents,
  // manual tabs, dispatched workers, and scheduled runs together.
  const hostCapacity = new HostCapacityAuthority()
  const childIdle = new Map()    // room -> bool (last idle report: in the quiet window)
  const childBetween = new Map() // room -> bool (between turns now — safe to restart per Contract #1)
  const childAnswer = new Map() // room -> bool (a card there needs a person's answer)
  const childPeer = new Map()  // room -> bool (a web client is watching this room)
  const readyRooms = new Set() // child subscribed + restored + announced usable room state
  // Claude usage snapshots ride the existing supervisor↔child IPC. The child
  // answers only with lanes on the built-in Anthropic provider; the supervisor
  // keeps the freshest snapshot and persists numbers + time only.
  const usageChildReqs = new Map() // reqId -> { rooms, snapshots, resolve, timer }
  const askClaudeSnapshots = () => new Promise((resolve) => {
    const rooms = [...children.keys()].filter((room) => children.get(room)?.connected !== false)
    if (!rooms.length) { resolve([]); return }
    const reqId = randomUUID()
    const pending = { rooms: new Set(rooms), snapshots: [], resolve, timer: null }
    pending.timer = setTimeout(() => {
      usageChildReqs.delete(reqId)
      resolve(pending.snapshots)
    }, 4000)
    pending.timer.unref?.()
    usageChildReqs.set(reqId, pending)
    for (const room of rooms) {
      try { children.get(room).send({ t: 'usage-claude-req', reqId }) } catch { pending.rooms.delete(room) }
    }
    if (!pending.rooms.size) {
      clearTimeout(pending.timer)
      usageChildReqs.delete(reqId)
      resolve(pending.snapshots)
    }
  })
  const usageReader = createProviderUsageReader({ askClaudeSnapshots, readClaudeLive: () => readClaudeUsageLive() })
  // thinkpool Ensemble cross-ROOM router (Tier 1): the supervisor is the only process
  // that knows every room on this machine, so it routes a child's read_session into the
  // target room's child and relays the reply back. roomNames feeds list_sessions; pairPending
  // maps an in-flight peek's reqId → the room that asked, so the target's reply finds its way home.
  const roomNames = new Map()  // room -> display name (for list_sessions)
  // pairPending: reqId -> { reply, askerRoom }. `reply(m)` delivers a target child's
  // pair-*-res back to its origin — a local asker child (Tier 1/local Tier 3) OR the
  // pair bus (a partner's request, Tier 2/3). askerRoom (or null for bus origin) lets
  // a dead-room cleanup drop only its own in-flight entries.
  const pairPending = new Map()
  // ── Tier 2/3 cross-MACHINE pair bus ─────────────────────────────────────────
  // The supervisor is the IPC↔bus bridge: it joins one per-pair Supabase channel
  // (tppair:<pairKey>, RLS-gated to the two real partners) per distinct partner, and
  // relays peek/post requests between a local room child and the partner's supervisor.
  // Spec: docs/specs/2026-06-30-cross-room-pair-bus.md
  const roomPartner = new Map()   // room -> the OTHER participant's uid (the pair partner), for 2-person rooms
  const pairChannels = new Map()  // partnerUid -> { channel, key, status } (one bus per distinct partner)
  const postBucket = new Map()    // partnerUid -> { count, resetAt } inbound cross-room-post rate limit (runaway-cost backstop)
  const POST_BUCKET = { max: 6, windowMs: 60_000 }   // ≤6 inbound cross-room posts / partner / minute
  let applyRequested = false   // a user clicked "apply" in some room (Slice 3)
  let pendingUpdate = null     // newest published version once the poll sees it
  let applyingUpdate = false
  let updateRequestedAt = null   // when the current explicit apply request arrived (announced in presence)
  let updateBackoffLogged = null   // version whose failed-handoff backoff was already logged
  const restartProbes = new Map() // nonce -> { pending rooms, ok, timer, resolve }
  const warned = new Set()
  const refused = new Map()   // room -> reason ('home'|'none'|'dir-gone'): owned but NOT served, announced in presence so the web shows a precise "attach this session" card instead of spinning

  // Account presence — so the web dashboard can show "● Bridge active" for this
  // account without per-room probing. We TRACK this machine (name + served room
  // codes + version) on a per-account channel; the dashboard subscribes read-only.
  const machine = os.hostname().replace(/\.local$/, '')

  // ── supervisor logging (cascade brg-instrument, supervisor-log lane) ─────────
  const SUP_ID = (randomUUID?.() || '').slice(0, 8)
  let lastClaimHeld = null // track state changes for claim_tick logging
  console.log(`◇ supervisor boot sup=${SUP_ID} host=${machine} pid=${process.pid} npx=${VERSION || 'dev'}`)

  if (!await syncRealtimeAuth(sb, currentAccessToken, SUPABASE_ANON)) {
    process.stderr.write('\n  ⚠ realtime auth could not be initialized; private bridge control is unavailable.\n')
  }
  const acct = sb.channel(`tpacct:${session.user.id}`, { config: { presence: { key: machine }, broadcast: { self: false } } })
  // The FULL presence meta (served room codes, readiness, refusals, the update
  // queue with room names) rides this owner-only private topic. The public
  // tpacct:<uid> topic carries only publicAccountPresence(): a room code is a
  // join key, and every past partner knows the owner's user id.
  const acctControl = sb.channel(`tpacct-control:${session.user.id}`, { config: { private: true, presence: { key: machine }, broadcast: { self: false } } })
  // MACHINE_ID (stable) vs BRIDGE_ID (per-boot) — see the declaration above.
  // Claims + auth-state ride MACHINE_ID; presence + readiness ride BRIDGE_ID.
  let restarting = false   // set by the "restart" broadcast → stop() exits non-zero so a supervisor respawns us
  // Account-control handlers are registered before the discovery loop is
  // initialized. Route early requests through a harmless placeholder, then
  // replace it once `tick` exists; this avoids a temporal-dead-zone crash during
  // supervisor bootstrap while still letting a live web room request discovery.
  let requestDiscoveryTick = () => {}
  // Web "attach this session" card → bind an unbound/new room to a local dir (and
  // optionally set it as the account default) so it serves WITHOUT a terminal command.
  // Rides the private, owner-gated control topic; the dir must exist on THIS machine.
  acctControl.on('broadcast', { event: 'bind-room' }, ({ payload }) => {
    const code = String(payload?.code || '').toUpperCase().trim()
    let dir = String(payload?.dir || '').trim()
    if (dir.startsWith('~')) dir = path.join(os.homedir(), dir.slice(1))
    if (!code || !dir) return
    if (!fs.existsSync(dir)) { process.stderr.write(`\n  ◇ bind ${code}: directory not found (${dir}) — ignored.\n`); return }
    bindDir(code, dir)
    if (payload?.setDefault) { saveDefaultDir(dir); process.stderr.write(`\n  ◆ default project dir set → ${dir}\n`) }
    process.stderr.write(`\n  ◆ ${code} bound → ${dir} (from the web). Serving…\n`)
    requestDiscoveryTick()
  })
  // A newly-created web room already knows its owner and has an authenticated,
  // owner-private account-control channel. Nudge discovery immediately instead
  // of waiting for the supervisor's 15-second reconciliation interval. `tick`
  // still re-queries owner-owned active rooms, so the browser cannot make this
  // host serve an arbitrary code.
  acctControl.on('broadcast', { event: 'serve-room' }, ({ payload }) => {
    const code = String(payload?.code || '').toUpperCase().trim()
    if (!/^[A-Z0-9]{4,12}$/.test(code)) return
    requestDiscoveryTick()
  })
  // Dashboard "Disconnect" → broadcast shutdown → clean exit (presence leaves, bar flips live).
  // If we're the auto-restarting background service (launchd KeepAlive / systemd
  // Restart=always sets AUTOUPDATE=1), a bare exit would be respawned ~2s later —
  // so the toggle would appear to do nothing (presence leaves, then rejoins).
  // Uninstall the account service FIRST so the supervisor won't restart us, then
  // stop. Mirrors the per-room session-deleted guard in bridge.mjs.
  acctControl.on('broadcast', { event: 'shutdown' }, async () => {
    process.stderr.write('\n  ◇ disconnect requested from the dashboard — stopping bridge.\n')
    // Hard-exit backstop, armed FIRST — independent of the SIGTERM round-trip,
    // the realtime socket, and every await below. If the graceful stop() wedges
    // (2026-06-18: a dashboard disconnect left this supervisor ALIVE holding
    // account.lock with no presence + service removed — a zombie that showed
    // "No bridge connected" on /code yet blocked any `npx thinkpool-pair`
    // restart), force the process down and release the lock so a fresh bridge
    // can take over. NOT unref'd: it must keep the loop alive until it fires.
    setTimeout(() => { try { releaseSingleton() } catch { /* noop */ } process.exit(0) }, 2500)
    if (runsAsService()) {
      try { const svc = await import('./service.mjs'); svc.uninstallService(null) } catch { /* noop */ }
    }
    process.kill(process.pid, 'SIGTERM')
  })
  // Dashboard "Restart" → broadcast restart → graceful stop with a NON-ZERO exit so
  // EVERY supervisor respawns us: launchd KeepAlive / systemd Restart=always respawn
  // regardless of exit code, and the bridge.mjs --supervise wrapper (room tier)
  // respawns on non-zero but treats 0 as a clean stop. Children persist + resume
  // their sessions (session-store), so the bounce is invisible in-room. Unlike shutdown
  // we do NOT uninstall the service. A plain foreground bridge has no supervisor, so it
  // just stops — restart is meaningful for the always-on bridge. Old bridges (pre-0.7.60)
  // don't subscribe to this event, so the dashboard button is a harmless no-op there.
  let restartPreparationRunning = false
  // A dashboard restart/update is an EXPLICIT apply request, but it is not
  // permission to interrupt a live turn or a pending human decision. Stage the
  // immutable runtime while work continues; applyIfIdle() owns the only
  // destructive edge. Shared by the account control topic and by a room's
  // "update" chip (forwarded by the room child): before 2026-12-05 the room
  // path only set applyRequested, so a pinned service with nothing staged never
  // applied while the room answered "queued" — the dashboard waited forever.
  async function prepareRequestedUpdate(versionHint) {
    if (restartPreparationRunning || applyingUpdate) return { ok: false, error: 'a bridge update is already being prepared' }
    restartPreparationRunning = true
    if (!applyRequested) updateRequestedAt = Date.now()
    announceUpdateStatus()
    try {
      const svc = await import('./service.mjs')
      const managed = svc.serviceActive(null)
      const staged = managed ? svc.stageServiceUpdate(null) : null
      if (managed && !staged) return { ok: false, error: 'the published runtime could not be staged; the existing bridge was left running' }
      // The advertised version is only a fallback marker for a foreground
      // supervisor. Managed hosts independently resolve and verify npm.
      pendingUpdate = staged || (typeof versionHint === 'string' ? versionHint : VERSION) || 'restart'
      applyRequested = true
    } catch (error) {
      return { ok: false, error: `restart preparation failed: ${error?.message || error}` }
    } finally {
      restartPreparationRunning = false
      if (!applyRequested) updateRequestedAt = null
      announceUpdateStatus()
    }
    void applyIfIdle()
    return { ok: true }
  }
  acctControl.on('broadcast', { event: 'restart' }, async ({ payload } = {}) => {
    const nonce = payload?.nonce
    const result = await prepareRequestedUpdate(payload?.version)
    try { await acctControl.send({ type: 'broadcast', event: 'restart-status', payload: { nonce, ok: result.ok, error: result.error } }) } catch { /* channel down */ }
  })
  // Withdraw an explicit apply request that is still waiting for a safe gap.
  // The staged runtime stays staged; only the person's request is dropped, so
  // the unattended idle-window fallback keeps its existing behaviour.
  acctControl.on('broadcast', { event: 'update-cancel' }, async ({ payload } = {}) => {
    const nonce = payload?.nonce
    let result = { ok: true }
    if (applyingUpdate) result = { ok: false, error: 'The bridge is already restarting.' }
    else if (restartPreparationRunning) result = { ok: false, error: 'The update is still being prepared. Try again in a moment.' }
    else { applyRequested = false; updateRequestedAt = null; announceUpdateStatus() }
    try { await acctControl.send({ type: 'broadcast', event: 'update-cancel-status', payload: { nonce, ...result } }) } catch { /* channel down */ }
  })
  // Throttled so a realtime reconnect storm can't machine-gun track() into the
  // per-client presence rate limit (ClientPresenceRateLimitReached → channel closed
  // → dashboard reads "no bridge" while sessions run; 2026-06-17/-22/-24). The 15s
  // tick + token-refresh callers are unaffected (their interval exceeds the window).
  // lastTrackStatus retains the most recent track()'s server verdict ('ok'|'timed out'|
  // 'error') so the presence self-echo watchdog can log WHY presence went dark.
  let lastTrackStatus = 'init'
  let accountAuthState = 'connected'
  const trackPresence = makeThrottledTrack(acct, { minMs: 5000, onStatus: (s) => { lastTrackStatus = s } })
  const trackPrivatePresence = makeThrottledTrack(acctControl, { minMs: 5000 })
  // `service` lets the dashboard show whether this bridge is the durable installed
  // service (always-on, survives reboot) vs a foreground `npx` run that dies with its
  // terminal — runsAsService() above (service-manager ground truth, not the env proxy).
  // providerPubKey: the bridge's RSA-OAEP public key (SPKI base64), generated +
  // persisted 0600 on first read. The dashboard imports it to SEAL a provider's API
  // key so it reaches the bridge without ever crossing the wire in the clear. Computed
  // ONCE (the keypair is stable across restarts). `providers` is the name-only registry
  // (id+name+model, NEVER the key or baseUrl) so the dashboard can list what's available
  // to spawn against — re-read each announce so an add/remove reflects immediately.
  // Both are additive; older clients ignore them (feature: multi-provider BYOK, slice 1).
  const PROVIDER_PUBKEY = publicKeyB64()
  const updateStatusNow = () => describeUpdateStatus({ requested: applyRequested, requestedAt: updateRequestedAt, target: pendingUpdate, preparing: restartPreparationRunning, applying: applyingUpdate, childBetween, childIdle, childAnswer, roomNames })
  let lastAnnouncedUpdate = ''
  // Presence is throttled (leading + trailing edge), so re-announcing on every
  // child idle report is cheap; only a CHANGED status costs a track().
  function announceUpdateStatus() {
    const key = JSON.stringify(updateStatusNow())
    if (key === lastAnnouncedUpdate) return
    try { pushPresence() } catch { /* re-announced on the next tick */ }
  }
  const pushPresence = () => {
    lastAnnouncedUpdate = JSON.stringify(updateStatusNow())
    const full = { name: machine, bridgeId: BRIDGE_ID, version: VERSION, rooms: [...children.keys()], readyRooms: [...readyRooms], refused: [...refused].map(([code, reason]) => ({ code, reason })), service: runsAsService(), providerPubKey: PROVIDER_PUBKEY, providers: announceProviders(), agents: agentVisibilityStates(installedAgentCommands()), usage: true, accountAuthState, update: updateStatusNow(), ts: Date.now() }
    trackPrivatePresence(full)
    return trackPresence(publicAccountPresence(full))
  }

  // Persist account-auth truth separately from process presence. Presence will vanish
  // when the old JWT expires; the claim row keeps the reconnect instruction visible on
  // the dashboard until this same bridge refreshes successfully or another bridge takes
  // over with a healthy login. Older databases simply reject this best-effort RPC.
  const reportAccountAuthState = async (state) => {
    try {
      await withTimeout(sb.rpc('report_bridge_auth_state', { p_bridge_id: MACHINE_ID, p_state: state }), 5000, 'report_bridge_auth_state')
    } catch { /* migration not present yet, offline, or the old JWT already expired */ }
  }

  // ── Provider registry — the multi-BYOK wire contract (slice 1). ─────────────
  // The private tpacct-control:<uid> join/send policy binds the sender to this
  // exact owner. Credentials stay in the Realtime handshake, never the payload.
  const provReply = (event, payload) => { try { acctControl.send({ type: 'broadcast', event, payload }) } catch { /* channel down */ } }
  acctControl.on('broadcast', { event: 'master-brief-cleanup' }, ({ payload }) => {
    const nonce = String(payload?.nonce || '')
    const transcript = String(payload?.transcript || '').trim()
    if (!nonce || !transcript || transcript.length > 12000) {
      provReply('master-brief-cleanup-res', { nonce, ok: false, error: 'That recording could not be cleaned up.' })
      return
    }
    const readyRoom = [...readyRooms].find((code) => children.get(code)?.connected !== false)
    const child = readyRoom ? children.get(readyRoom) : null
    if (!child) {
      provReply('master-brief-cleanup-res', { nonce, ok: false, error: 'Open a room with a connected agent to clean this Brief.' })
      return
    }
    try {
      child.send({ t: 'master-brief-cleanup', nonce, transcript, speaker: payload?.speaker })
    } catch {
      provReply('master-brief-cleanup-res', { nonce, ok: false, error: 'The connected agent was unavailable.' })
    }
  })
  // provider-add {sealed, nonce} → decrypt, validate, append, re-announce.
  acctControl.on('broadcast', { event: 'provider-add' }, async ({ payload }) => {
    const nonce = payload?.nonce
    let fields
    // Decrypt failures answer ok:false WITHOUT logging the ciphertext or plaintext
    // (security invariant d) — a bare boolean, never the sealed blob or the key.
    try { fields = unseal(payload?.sealed) } catch { return provReply('provider-add-res', { nonce, ok: false, error: 'could not decrypt the sealed payload' }) }
    const r = addProvider(fields)
    if (r.ok) { pushPresence(); process.stderr.write(`\n  ◆ provider added (${String(fields?.name || '').slice(0, 40)}) — re-announced.\n`) }
    provReply('provider-add-res', { nonce, ok: r.ok, error: r.ok ? undefined : r.error, id: r.ok ? r.id : undefined })
  })
  // provider-add-model {id, model, name?, nonce} → clone the source row's
  // baseUrl + key HOST-SIDE onto a new model, re-announce. Deliberately carries NO
  // `sealed` envelope: the key never leaves the bridge for this op, so there is
  // nothing to decrypt. Owner-authed exactly like its siblings.
  acctControl.on('broadcast', { event: 'provider-add-model' }, async ({ payload }) => {
    const nonce = payload?.nonce
    const r = addProviderModel({ id: payload?.id, model: payload?.model, name: payload?.name })
    if (r.ok) { pushPresence(); process.stderr.write(`\n  ◆ model added to an existing provider (${String(payload?.model || '').slice(0, 40)}) — re-announced.\n`) }
    provReply('provider-add-model-res', { nonce, ok: r.ok, error: r.ok ? undefined : r.error, id: r.ok ? r.id : undefined })
  })
  // provider-remove {id, nonce} → remove (built-in refuses), re-announce.
  acctControl.on('broadcast', { event: 'provider-remove' }, async ({ payload }) => {
    const nonce = payload?.nonce
    const r = removeProvider(payload?.id)
    if (r.ok) { pushPresence(); process.stderr.write('\n  ◆ provider removed — re-announced.\n') }
    provReply('provider-remove-res', { nonce, ok: r.ok, error: r.ok ? undefined : r.error })
  })
  // providers-list-req {nonce} → the masked list (keyHint = last 4 chars only).
  acctControl.on('broadcast', { event: 'providers-list-req' }, async ({ payload }) => {
    const nonce = payload?.nonce
    provReply('providers-list-res', { nonce, ok: true, providers: listProviders() })
  })
  // usage-req {nonce, bridgeId} → usage-res {nonce, ok, bridgeId, providers}.
  // Only the bridge whose BRIDGE_ID matches answers, so a second machine on the
  // account cannot put its readings on this machine's card. Nothing here logs
  // values, keys, URLs or account data.
  const usageRpc = createUsageRpcHandler({ ownBridgeId: BRIDGE_ID, readUsage: () => usageReader.read() })
  acctControl.on('broadcast', { event: 'usage-req' }, async ({ payload }) => {
    await usageRpc(payload, provReply)
  })
  // agent-visibility-set {cmd, enabled, nonce} changes only the web picker.
  // The runtime stays installed and explicit runtime requests keep working.
  acctControl.on('broadcast', { event: 'agent-visibility-set' }, async ({ payload }) => {
    const nonce = payload?.nonce
    const installed = installedAgentCommands()
    const r = setAgentPickerVisibility(payload?.cmd, payload?.enabled === true, { installed })
    if (r.ok) {
      pushPresence()
      for (const child of children.values()) {
        try { child.send({ t: 'agent-visibility-changed' }) } catch { /* child may be exiting */ }
      }
      process.stderr.write(`\n  ◆ terminal picker agents updated — ${r.agents.filter((agent) => agent.enabled).map((agent) => agent.cmd).join(', ')} visible.\n`)
    }
    provReply('agent-visibility-res', { nonce, ok: r.ok, error: r.ok ? undefined : r.error, agents: r.ok ? r.agents : undefined })
  })

  // ENABLE presence delivery + the self-echo's ground truth. supabase-js only asks
  // the server for presence state when a presence callback is bound at join time —
  // with no listener, presenceState() stays {} FOREVER even while our own track()
  // lands fine. That blind spot made the 0.7.174 self-echo watchdog false-positive
  // respawn the supervisor every ~2.5 min ("the bridge disconnects and reconnects
  // randomly", 2026-07-09 — nine respawns in an hour, track=ok on every one).
  // Binding sync does two jobs: turns presence delivery ON (the echo becomes real)
  // and stamps presenceSyncSeenAt. acctSubscribedAt bounds the startup case where
  // SUBSCRIBED fires but the first sync never arrives: that is a broken Realtime
  // channel, not an unknowable state, once the listener was attached before join.
  let presenceEvidence = reducePresenceChannelEvidence()
  let initialTickDone = false
  let readinessWritten = false
  const publishReadiness = () => {
    if (readinessWritten || !initialTickDone) return
    let present = false
    try { present = supervisorPresenceEchoed(acct.presenceState?.(), machine, BRIDGE_ID, VERSION) } catch { present = false }
    if (!present) return
    readinessWritten = writeSupervisorReady({ version: VERSION, bridgeId: BRIDGE_ID })
    if (!readinessWritten) process.stderr.write('\n  ◇ Could not record local supervisor readiness; the bridge remains running but installers will not claim it was confirmed.\n')
  }
  acct.on('presence', { event: 'sync' }, () => {
    presenceEvidence = reducePresenceChannelEvidence(presenceEvidence, 'sync')
    publishReadiness()
  })

  // Re-track on EVERY (re)subscribe, not just the first: a realtime reconnect
  // (network blip, or a token swap mid-flight) rejoins the channel and must
  // re-announce, or the dashboard would read "no bridge" until the next restart.
  const initialAccountRealtime = await subscribeWithoutStartupDeadlock(acct, (st) => {
    if (st === 'SUBSCRIBED') {
      presenceEvidence = reducePresenceChannelEvidence(presenceEvidence, st)
      pushPresence()
    }
    else if (st === 'CLOSED' || st === 'CHANNEL_ERROR' || st === 'TIMED_OUT') {
      // Invalidate the old generation before inspecting presenceState again. The
      // channel retains a local self key across failures; accepting that cache is
      // what left the managed service zombified while a fresh foreground run worked.
      presenceEvidence = reducePresenceChannelEvidence(presenceEvidence, st)
      // Realtime dropped (the 2026-07-08 `realtime CLOSED` blip). The socket normally
      // auto-reconnects, but nudge it so presence — and the claim heartbeat that shares
      // this client — recover instead of the loop standing by against its own stale row.
      // The callback stays wired for the channel's life, so later rejoins re-fire it.
      try { sb.realtime?.connect?.() } catch { /* noop */ }
    }
  })
  if (!initialAccountRealtime.connected) {
    process.stderr.write(`\n  ◇ account realtime not ready at startup (${initialAccountRealtime.status}) — staying alive and recovering in process.\n`)
  }
  const initialAccountControl = await subscribeWithoutStartupDeadlock(acctControl, (st) => {
    // The owner's dashboard reads the full presence here, so every (re)join
    // re-announces exactly like the public channel does.
    if (st === 'SUBSCRIBED') { try { pushPresence() } catch { /* re-announced on the next tick */ } }
    else if (st === 'CLOSED' || st === 'CHANNEL_ERROR' || st === 'TIMED_OUT') {
      process.stderr.write(`\n  ⚠ private account control ${st}; host-changing dashboard actions are unavailable until Realtime reconnects.\n`)
    }
  })
  if (!initialAccountControl.connected) {
    process.stderr.write(`\n  ◇ private account control not ready at startup (${initialAccountControl.status}) — presence remains available.\n`)
  }

  // Keep the account JWT fresh so the presence socket never gets deauthed at
  // expiry (the 2026-06-17 "No bridge connected while sessions run" bug). On each
  // refresh: persist the rotated refresh token + re-announce presence.
  const keepFresh = scheduleTokenRefresh({
    sb,
    refreshClient,
    setAccessToken,
    session,
    crossLock: rotationCrossLockFor(sb),
    onRefreshed: async (s) => {
      accountAuthState = 'connected'
      // refreshAccountSession already persisted under the refresh lock. A
      // second write here could overwrite a newer login or sibling rotation.
      pushPresence()
      await reportAccountAuthState('connected')
      // Push the rotated owner token to every live child so their authed writes
      // (code-mockup) never go stale on a long session (whip L16).
      currentAccessToken = s.access_token || currentAccessToken
      for (const c of children.values()) { try { c.send({ t: 'token', accessToken: currentAccessToken }) } catch { /* child not ready */ } }
    },
    onReconnectRequired: async (error, failedRefreshToken) => {
      if (loadAuth()?.refresh_token !== failedRefreshToken) return
      accountAuthState = 'reconnect-required'
      pushPresence()
      await reportAccountAuthState('reconnect-required')
      process.stderr.write(`\n  ◇ This bridge lost its thinkpool account link (${error.code}).\n    Reconnect it:  npx thinkpool-pair@latest login\n`)
    },
    forceMs: parseInt(process.env.TP_TOKEN_REFRESH_FORCE_MS, 10) || 0,
  })

  // ── cross-machine single active bridge (INV-2) ──────────────────────────────
  // account.lock guards THIS Mac; this claim guards the ACCOUNT across Macs. We
  // serve rooms ONLY while we hold the claim. A non-holder stands by (stays alive
  // for launchd KeepAlive, serves nothing) and takes over only when the holder's
  // heartbeat goes stale — so two launchd bridges never flap respawning. Two Macs
  // both serving one account is the cross-machine half of the terminal-reconcile
  // reap that lost room XE3IQ's history.
  // Spec: docs/specs/2026-06-25-single-bridge-durable-history.md (INV-2)
  let claimHeld = false
  let claimFencing = 0
  let standbyHost = null
  // Wall-clock of the last SUCCESSFUL claim RPC. The heartbeat watchdog (below) uses it to
  // detect a wedged loop and self-heal — the 2026-07-08 outage stood by against its OWN
  // 564s-stale row because the tick had frozen and the heartbeat simply stopped.
  let lastClaimOkAt = Date.now()
  // Presence self-echo watchdog state (2026-07-08 recurrence). claim_bridge rides HTTP and
  // stays healthy, so claimLoopWedged is blind to a zombie realtime channel where track()
  // lands nowhere. The server's presence SYNC echoing OUR OWN `machine` key back into
  // acct.presenceState() is the only proof a track() actually reached the server.
  let selfEchoMissingSince = 0        // wall-clock we first saw our own key missing (0 = present/ok)
  let presenceRecycledForMissing = 0  // de-dupe: the missing-since value we already forced a recycle for
  // Bridge enrollment (cross-bridge P2): heartbeats a code_bridges row for
  // MACHINE_ID so the account UI can list + revoke devices. Best-effort — an
  // older database without the RPC changes nothing. Revocation is ENFORCED by
  // claim_bridge (held=false), so a revoked device stands by within one tick and
  // self-heals on unrevoke; this call only surfaces the reason in the log.
  let lastEnrollReason = ''
  const refreshEnrollment = async () => {
    try {
      const { data } = await withTimeout(sb.rpc('enroll_bridge', { p_bridge_id: MACHINE_ID, p_label: bridgeLabel(), p_version: VERSION }), 10_000, 'enroll_bridge')
      const r = Array.isArray(data) ? data[0] : data
      const reason = r?.reason || ''
      if (reason !== lastEnrollReason) {
        if (reason === 'revoked') process.stderr.write(`\n  ◇ this device was revoked from your thinkpool account — standing by.\n    Restore it from the account page to serve again.\n`)
        else if (reason === 'foreign') process.stderr.write(`\n  ◇ this machine's bridge identity belongs to a different thinkpool account.\n    Remove ~/.thinkpool-pair/bridge-id and relink to enroll fresh.\n`)
        lastEnrollReason = reason
      }
    } catch { /* pre-P2 database or transient — enrollment is best-effort */ }
  }
  const refreshClaim = async () => {
    try {
      // Time-box the RPC: a half-open realtime socket must not freeze the heartbeat (and
      // the tick that awaits it) forever. On timeout we throw → keep the prior held state.
      const { data, error } = await withTimeout(sb.rpc('claim_bridge', { p_bridge_id: MACHINE_ID, p_hostname: machine }), 10_000, 'claim_bridge')
      // A rejected call returns { data: null, error }. Reading that null as
      // held=false made the bridge announce "another device (?) took over" and
      // stand down every room the moment the owner turned on two-factor
      // (2026-12-04). An error is NOT a claim verdict: keep the prior state,
      // and refresh the login at once if the server wants an aal2 token.
      if (error) {
        if (isMfaRequiredError(error)) keepFresh.refreshNow('two-factor is on for this account')
        throw Object.assign(new Error(error.message || 'claim_bridge failed'), { cause: error })
      }
      lastClaimOkAt = Date.now()
      keepFresh.resetForcedBackoff()
      const c = Array.isArray(data) ? data[0] : data
      const held = !!c?.held
      const host = c?.holder_host || '?'
      if (held && !claimHeld) process.stderr.write(`\n  ◆ holding this account — serving your rooms (single active bridge).\n`)
      else if (!held && claimHeld) process.stderr.write(`\n  ◇ another device (${host}) took over this account — standing by.\n`)
      else if (!held && standbyHost !== host) process.stderr.write(`\n  ◇ another device (${host}) is serving this account — standing by.\n    (this Mac takes over automatically if that device goes offline.)\n`)
      claimHeld = held
      claimFencing = held && Number.isSafeInteger(Number(c?.fencing)) && Number(c.fencing) > 0 ? Number(c.fencing) : 0
      standbyHost = held ? null : host

      // ── supervisor claim_tick logging (cascade brg-instrument) ─────────────────
      if (lastClaimHeld !== held) {
        console.log(`claim_tick sup=${SUP_ID} held=${held} holder=${held ? machine : host}`)
        lastClaimHeld = held
      }

      return held
    } catch {
      // Transient claim error: keep serving if we already hold; never START
      // serving on an unknown claim (that's the double-serve we're preventing).
      return claimHeld
    }
  }

  // ── pair-bus plumbing (function declarations hoist, so order here is free) ──
  const pairBus = createPairBusBroker({ channels: pairChannels, randomId: randomUUID })
  // Requests go to the partner of the room that asked, never to every partner: rooms are
  // reachable only within the same pair (list_pair_rooms), so nobody else can hold the target.
  const localReachable = (room, target, author = 'other') => reachesLocalRoom({ author, partnerUid: roomPartner.get(room), targetPartnerUid: roomPartner.get(target) })
  const pairReachable = (room) => pairChannels.has(roomPartner.get(room))
  const busRequestCollect = (room, event, payload, windowMs) => pairBus.requestCollect(roomPartner.get(room), event, payload, windowMs)
  const authorizedPairRooms = async (sourceRoom) => {
    try {
      const listed = await withTimeout(sb.rpc('list_pair_rooms', { p_code: sourceRoom }), 2500, 'paired-room roster')
      if (listed?.error || !Array.isArray(listed?.data)) return { verified: false, rooms: [] }
      return { verified: true, rooms: listed.data }
    } catch { return { verified: false, rooms: [] } }
  }
  // Inbound cross-room-post rate limit, per partner (a partner's agent posting into
  // MY rooms spends MY tokens — the runaway-cost backstop, on top of the per-turn cap).
  const allowInboundPost = (partnerUid) => {
    const now = Date.now()
    let b = postBucket.get(partnerUid)
    if (!b || now >= b.resetAt) { b = { count: 0, resetAt: now + POST_BUCKET.windowMs }; postBucket.set(partnerUid, b) }
    if (b.count >= POST_BUCKET.max) return false
    b.count++; return true
  }

  // ── bus REQUEST handlers (a partner's supervisor → me). partnerUid is bound per
  // channel, so a request arriving on partner P's bus is trusted as from P (the
  // channel is RLS-gated to {me, P}); I only ever answer for rooms I serve AND share
  // with P (roomPartner === P) — defense in depth behind the channel firewall.
  const onPeerListReq = (partnerUid, ch, payload) => {
    // EN-M4 — the kill-switch must gate the ANSWERING side too. TP_CROSSROOM_OFF on THIS
    // device means "no cross-session reach here", which has to include refusing to EXPOSE
    // this device's rooms to a peer — otherwise a partner still reads in while you've opted
    // out. (TP_PAIRBUS_OFF already disables the bus entirely.)
    if (process.env.TP_PAIRBUS_OFF === '1' || process.env.TP_CROSSROOM_OFF === '1') return
    const rooms = [...children.keys()].filter((r) => roomPartner.get(r) === partnerUid).map((r) => ({ code: r, name: roomNames.get(r) || null, host: machine }))
    try { ch.send({ type: 'broadcast', event: 'peer-list-res', payload: { nonce: payload?.nonce, rooms } }) } catch { /* channel down */ }
  }
  const onPeerPeekReq = (partnerUid, ch, payload) => {
    const reply = (extra) => { try { ch.send({ type: 'broadcast', event: 'peer-peek-res', payload: { nonce: payload?.nonce, ...extra } }) } catch { /* channel down */ } }
    if (process.env.TP_PAIRBUS_OFF === '1' || process.env.TP_CROSSROOM_OFF === '1') return reply({ error: 'Cross-session reach is off on this device.' })
    const target = String(payload?.targetRoom || '').toUpperCase().trim()
    const tc = children.get(target)
    if (!tc || roomPartner.get(target) !== partnerUid) return reply({ error: `Room ${target} is not a room this device shares with you.` })
    const reqId = randomUUID()
    pairPending.set(reqId, { reply: (mm) => reply({ text: mm.text, error: mm.error }), askerRoom: null })
    try { tc.send({ t: 'pair-peek-local', reqId, terminal: payload.terminal, lines: payload.lines }) }
    catch { pairPending.delete(reqId); reply({ error: `Could not reach room ${target}.` }) }
  }
  const onPeerPostReq = (partnerUid, ch, payload) => {
    const reply = (extra) => { try { ch.send({ type: 'broadcast', event: 'peer-post-res', payload: { nonce: payload?.nonce, ...extra } }) } catch { /* channel down */ } }
    if (process.env.TP_PAIRBUS_OFF === '1') return reply({ error: 'Cross-room posting is off on this device.' })
    if (!allowInboundPost(partnerUid)) return reply({ error: 'Too many cross-room posts to this device right now — try again shortly.' })
    const target = String(payload?.targetRoom || '').toUpperCase().trim()
    const tc = children.get(target)
    if (!tc || roomPartner.get(target) !== partnerUid) return reply({ error: `Room ${target} is not a room this device shares with you.` })
    const reqId = randomUUID()
    pairPending.set(reqId, { reply: (mm) => reply({ ok: mm.ok, ref: mm.ref, error: mm.error }), askerRoom: null })
    try { tc.send({ t: 'pair-post-local', reqId, fromRoom: payload.fromRoom, fromHost: payload.fromHost, fromTerminalName: payload.fromTerminalName, text: payload.text, terminal: payload.terminal }) }
    catch { pairPending.delete(reqId); reply({ error: `Could not reach room ${target}.` }) }
  }
  // Join the per-pair bus for `partnerUid` (idempotent). The channel is PRIVATE so
  // Realtime Authorization (RLS on realtime.messages, migration 20260630120000) gates
  // both join and broadcast to the two real partners — a stranger never joins.
  const subscribePairBus = (partnerUid, key) => {
    if (!partnerUid || pairChannels.has(partnerUid)) return
    const topic = pairTopic(key); if (!topic) return
    const ch = sb.channel(topic, { config: { private: true, broadcast: { self: false } } })
    const entry = { channel: ch, key, status: PAIR_BUS_STATUS.JOINING }
    ch.on('broadcast', { event: 'peer-list-req' }, ({ payload }) => onPeerListReq(partnerUid, ch, payload))
      .on('broadcast', { event: 'peer-list-res' }, ({ payload }) => pairBus.resolve(partnerUid, payload))
      .on('broadcast', { event: 'peer-peek-req' }, ({ payload }) => onPeerPeekReq(partnerUid, ch, payload))
      .on('broadcast', { event: 'peer-peek-res' }, ({ payload }) => pairBus.resolve(partnerUid, payload))
      .on('broadcast', { event: 'peer-post-req' }, ({ payload }) => onPeerPostReq(partnerUid, ch, payload))
      .on('broadcast', { event: 'peer-post-res' }, ({ payload }) => pairBus.resolve(partnerUid, payload))
      .subscribe((status) => {
        entry.status = pairBusStatusFromRealtime(status)
        if (status === 'SUBSCRIBED') process.stderr.write(`\n  ◆ pair bus subscribed — cross-machine Ensemble reach with your partner.\n`)
        else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') process.stderr.write(`\n  ◇ pair bus ${status.toLowerCase().replace('_', ' ')} — partner rooms are offline until it reconnects.\n`)
      })
    pairChannels.set(partnerUid, entry)
  }
  // Forward a local child's cross-room request to the bus (Tier 2 peek / Tier 3 post)
  // when the target room is NOT served on this machine. Used inside the child handler.
  const busPeek = (fromRoom, targetRoom, terminal, lines) => pairBus.requestFirst(roomPartner.get(fromRoom), 'peer-peek-req', { targetRoom, terminal, lines }, CROSSROOM_BUS.busTimeoutMs)
  const busPost = (targetRoom, terminal, text, fromRoom, fromTerminalName) => pairBus.requestFirst(roomPartner.get(fromRoom), 'peer-post-req', { targetRoom, terminal, text, fromRoom, fromHost: machine, fromTerminalName }, 180_000)

  // Re-entrancy guard: bind-room fires tick() AND a 15s interval fires tick(); tick
  // awaits a code_sessions query before children.set(), so two overlapping runs can
  // both see children.has(room) false and DOUBLE-SPAWN a 2nd bridge for one room
  // (two bridges per room = the CASCADE-delete / ghost-terminal hazard). Serialize.
  // SELF-HEALING guard (2026-07-08): a plain boolean stuck `true` was the wedge — a tick
  // that hung on a half-open socket never ran its `finally`, so `ticking` stayed true and
  // every later tick returned early forever (heartbeat dead, own row goes 564s stale). Use
  // a start-timestamp instead: a prior run older than 60s is presumed wedged and we proceed
  // anyway (the timed-out awaits inside now guarantee it eventually unwinds).
  let tickingSince = 0
  const tick = async () => {
    const now = Date.now()
    if (tickingSince && now - tickingSince < 60_000) return   // a genuine in-flight tick
    tickingSince = now
    try { await tickBody() } finally { if (tickingSince === now) tickingSince = 0 }
  }
  requestDiscoveryTick = () => { void tick().catch(() => {}) }
  // Expose for the watchdog to force-unwedge the guard after a reconnect.
  const clearTickGuard = () => { tickingSince = 0 }
  const tickBody = async () => {
    // Bridge enrollment rides the same 15s reconcile (P2): heartbeat + revocation
    // surface. Best-effort and time-boxed; never blocks the claim below.
    await refreshEnrollment()
    // Hold the account claim before serving anything (cross-machine guard). When
    // standing by, make sure we're serving nothing and wait for the next tick.
    if (!(await refreshClaim())) {
      if (children.size) for (const [, ch] of children) { try { ch.kill('SIGTERM') } catch { /* noop */ } }
      pushPresence()
      return
    }
    let rooms = []
    let discoverySucceeded = false
    const me = session.user.id
    try {
      // Discovery (Contract C-CODE-2, owner-only since 2026-07-06): a host bridges ONLY
      // the sessions it OWNS. RLS returns owned OR participant rooms; the owner filter
      // keeps rooms you merely JOINED as a guest out of auto-serve — your machine never
      // spawns into another owner's session (cross-person serving removed; pairing is
      // read-only peer peek, not hosting). The web watches tpacct:<session-owner>.
      const { data, error } = await sb.from('code_sessions')
        .select('code,name,last_active_at,owner_id,participants,closed_at')
        .eq('owner_id', me)
        .is('closed_at', null)
        .order('last_active_at', { ascending: false })
        .limit(20)
      if (error) throw error
      rooms = data || []
      discoverySucceeded = true
      // Prune refused entries for rooms we can no longer serve — owned OR granted (only
      // on a SUCCESSFUL fetch, so a transient query error never wipes the set).
      const servableCodes = new Set(rooms.map((r) => r.code))
      for (const c of [...refused.keys()]) if (!servableCodes.has(c)) refused.delete(c)
    } catch { /* transient — keep existing children, retry next tick */ }
    // The realtime shutdown broadcast is an acceleration, never the lifecycle
    // authority. Reconcile every successful discovery read so a bridge that missed
    // `session-deleted` still stops after its room is closed, deleted, or transferred.
    if (discoverySucceeded) {
      for (const room of supervisorRoomsToStop({ rooms, childRooms: children.keys(), myUid: me })) {
        const child = children.get(room)
        if (!child) continue
        console.log(`child_retire sup=${SUP_ID} room=${room} pid=${child.pid || '?'} reason=not-active-owned`)
        try { child.kill('SIGTERM') } catch { /* child exit reconciliation retries next tick */ }
      }
    }
    const dirs = loadDirs()
    const served = loadServed()
    for (const r of rooms) {
      const room = r.code
      if (!room || children.has(room)) { if (room) refused.delete(room); continue }   // served → not refused
      // Defense-in-depth behind the owner-only query above: serve iff we OWN the room.
      if (!supervisorServes({ ownerId: r.owner_id, myUid: me, closedAt: r.closed_at })) continue
      // Resolve the serve dir: explicit bind > last-served memory > launch dir. REFUSE
      // to auto-serve an unbound room from $HOME — that strips the agent's resume context
      // (cwd-keyed SDK sessions) and shows your home folder as the repo (FVIHV1DE).
      // Default-dir precedence for an unbound room: explicit user default > Claude Code's
      // most-recent project dir (zero-config — where you actually code) > launch cwd ($HOME,
      // which then gets refused). So a new session auto-attaches to your active repo with no setup.
      const choice = resolveServeDir({ bound: dirs[room], remembered: served[room], defaultDir: loadDefaultDir() || claudeRecentProjectDir() || DEFAULT_DIR, home: os.homedir() })
      if (choice.refuse) {
        refused.set(room, choice.reason)
        if (!warned.has(room)) {
          warned.add(room)
          const why = choice.reason === 'home'
            ? `no project directory set — refusing to serve it from your home folder (${choice.dir}); the agent would lose its session context and the room would show "${path.basename(choice.dir)}" as the repo.`
            : 'no directory to serve it from.'
          process.stderr.write(`\n  ◇ ${room}: ${why}\n    Bind it to its repo:  ${pairCli('bind', room, '<repo-dir>')}\n`)
        }
        continue
      }
      const dir = choice.dir
      if (!fs.existsSync(dir)) {
        refused.set(room, 'dir-gone')
        if (!warned.has(room)) { warned.add(room); process.stderr.write(`\n  ◇ ${room}: bound directory is gone (${dir}) — re-bind it.\n`) }
        continue
      }
      warned.delete(room)
      refused.delete(room)   // about to serve → clear any prior refusal
      // Learn this room → dir so a later relaunch from $HOME resumes it HERE (the real
      // repo) instead of the home-dir fallback. Only the auto path is remembered; an
      // explicit bind already persists in dirs.json.
      if (choice.fromDefault) rememberServed(room, dir)
      roomNames.set(room, r.name || null)   // feed list_sessions (cross-room roster)
      process.stderr.write(`\n  ◆ serving ${room}${r.name ? ` "${r.name}"` : ''}  →  ${dir}${dirs[room] ? '' : ' (default)'}\n`)
      // Children NEVER self-update (only the supervisor restart re-resolves
      // @latest); they report idle to us over IPC so we can restart at a moment
      // when every session is quiet. Strip AUTOUPDATE so an inherited service env
      // can't make a child self-exit; flag it as an account child instead.
      const env = { ...process.env, THINKPOOL_PAIR_ACCOUNT_CHILD: '1', TP_ACCOUNT_BRIDGE_ID: MACHINE_ID, TP_ACCOUNT_BRIDGE_FENCING: String(claimFencing) }
      delete env.THINKPOOL_PAIR_AUTOUPDATE
      // Hand the child the owner JWT for authed web writes (code-mockup, L16).
      if (currentAccessToken) env.TP_ACCESS_TOKEN = currentAccessToken

      // ── supervisor child_spawn logging (cascade brg-instrument) ─────────────────
      const alreadyHad = children.has(room)
      const memory = hostMemoryAdmission(`spawn the room bridge for ${room}`)
      if (!memory.ok) {
        if (!warned.has(`memory:${room}`)) {
          warned.add(`memory:${room}`)
          process.stderr.write(`\n  ◇ ${room}: ${memory.reason}\n`)
        }
        refused.set(room, 'host-memory')
        continue
      }
      warned.delete(`memory:${room}`)
      const child = spawn(process.execPath, [BRIDGE, room, '--headless', '--auto=claude'], { cwd: dir, stdio: ['inherit', 'inherit', 'inherit', 'ipc'], env })
      console.log(`child_spawn sup=${SUP_ID} room=${room} pid=${child.pid} dir=${dir} had_prior=${alreadyHad}`)

      children.set(room, child)
      readyRooms.delete(room)
      childIdle.set(room, false)   // unknown until it reports → never restart a fresh child
      childBetween.set(room, false)
      childAnswer.set(room, false)
      childPeer.set(room, false)
      child.on('message', (m) => {
        if (!m) return
        if (m.t === 'room-ready') {
          readyRooms.add(room)
          console.log(`child_ready sup=${SUP_ID} room=${room} pid=${child.pid}`)
          pushPresence()
        }
        else if (m.t === 'idle') {
          childIdle.set(room, !!m.idle)
          childBetween.set(room, m.between != null ? !!m.between : !!m.idle)
          childAnswer.set(room, m.answer === true)
          childPeer.set(room, !!m.webPeer)
          announceUpdateStatus()
          void applyIfIdle()
        }
        else if (m.t === 'busy') { childIdle.set(room, false); childBetween.set(room, false); announceUpdateStatus() }
        else if (m.t === 'master-brief-cleanup-res') {
          provReply('master-brief-cleanup-res', {
            nonce: m.nonce,
            ok: m.ok === true,
            ...(m.brief ? { brief: m.brief } : {}),
            ...(m.error ? { error: m.error } : {}),
          })
        }
        else if (m.t === 'capacity-acquire') {
          const result = hostCapacity.acquire({ room, terminalId: m.terminalId })
          try { child.send({ t: 'capacity-acquire-result', reqId: m.reqId, ...result }) } catch {
            if (result.ok) hostCapacity.release({ room, terminalId: m.terminalId })
          }
        }
        else if (m.t === 'capacity-release') {
          const released = hostCapacity.release({ room, terminalId: m.terminalId })
          // Tell other room bridges that host capacity changed; people can retry.
          if (released) {
            for (const peer of children.values()) {
              try { peer.send({ t: 'capacity-changed' }) } catch { /* child may be exiting */ }
            }
          }
        }
        else if (m.t === 'usage-claude-snapshot') {
          // Stored the moment a built-in Claude lane reports it, independent of
          // dashboard reads; an older event never replaces a newer snapshot.
          if (m.snapshot) storeClaudeSnapshotIfNewer(m.snapshot)
        }
        else if (m.t === 'usage-claude-res') {
          const pending = usageChildReqs.get(m.reqId)
          if (!pending) return
          if (Array.isArray(m.snapshots)) pending.snapshots.push(...m.snapshots)
          pending.rooms.delete(room)
          if (!pending.rooms.size) {
            clearTimeout(pending.timer)
            usageChildReqs.delete(m.reqId)
            pending.resolve(pending.snapshots)
          }
        }
        else if (m.t === 'restart-probe-result') {
          const probe = restartProbes.get(m.nonce)
          if (!probe || !probe.pending.has(room) || children.get(room) !== child) return
          probe.pending.delete(room)
          probe.ok = probe.ok && m.between === true
          childBetween.set(room, m.between === true)
          if (!probe.pending.size) {
            clearTimeout(probe.timer)
            restartProbes.delete(m.nonce)
            probe.resolve(probe.ok)
          }
        }
        else if (m.t === 'apply-update') { void prepareRequestedUpdate(m.version) }   // user clicked the chip
        // ── thinkpool Ensemble cross-ROOM routing ──────────────────────────────
        // `room` here is the room that sent the message (this closure is per-child).
        // A target room may be LOCAL (another child on this machine — Tier 1 peek /
        // local Tier 3 post) or REMOTE (the partner's machine, over the pair bus —
        // Tier 2 peek / cross-machine Tier 3 post). list merges both.
        else if (m.t === 'pair-list-req') {
          ;(async () => {
            if (process.env.TP_CROSSROOM_OFF === '1') { try { child.send({ t: 'pair-list-res', reqId: m.reqId, rooms: [], error: 'Cross-session reach is turned off on this bridge.' }) } catch { /* child gone */ } return }
            const others = [...children.keys()].filter((r) => r !== room)
            const local = others.filter((r) => localReachable(room, r, m.author)).map((r) => ({ code: r, name: roomNames.get(r) || null }))
            let authorized = []; let replies = []
            if (process.env.TP_PAIRBUS_OFF !== '1') {
              const result = await Promise.all([
                authorizedPairRooms(room),
                pairReachable(room) ? busRequestCollect(room, 'peer-list-req', {}, 1200) : Promise.resolve([]),
              ])
              authorized = result[0].rooms; replies = result[1]
            }
            const remote = mergePairRoomRoster({ authorized, replies, myUid: session.user.id, localCodes: children.keys() })
            try { child.send({ t: 'pair-list-res', reqId: m.reqId, rooms: [...local, ...remote], ...(local.length < others.length ? { note: SHARED_ROOMS_ONLY_NOTE } : {}) }) } catch { /* child gone */ }
          })()
        }
        else if (m.t === 'pair-peek-req') {
          ;(async () => {
            const reply = (extra) => { try { child.send({ t: 'pair-peek-res', reqId: m.reqId, ...extra }) } catch { /* child gone */ } }
            const cloudReply = async (target, authorized) => {
              if (!authorized.verified) return reply({ error: `Room ${target}'s pair authorization could not be verified, so its cloud transcript was not read.` })
              try {
                const text = await withTimeout(readCloudSessionTranscript({
                  sb,
                  targetRoom: target,
                  terminal: m.terminal,
                  lines: m.lines,
                }), 5_000, 'paired cloud transcript')
                return reply({ text })
              } catch (error) {
                return reply({ error: `Room ${target}'s host bridge is offline, and its cloud transcript could not be read: ${error?.message || error}` })
              }
            }
            if (process.env.TP_CROSSROOM_OFF === '1') return reply({ error: 'Cross-session reach is turned off on this bridge.' })
            const target = String(m.targetRoom || '').toUpperCase().trim()
            if (!target || target === room) return reply({ error: `${target || 'That'} is not another of your active sessions.` })
            const tc = children.get(target)
            if (tc && !localReachable(room, target, m.author)) return reply({ error: SHARED_ROOMS_ONLY_NOTE })
            if (tc) {   // LOCAL target — forward to that child; route its reply home
              const reqId = randomUUID()
              pairPending.set(reqId, { reply: (mm) => reply({ text: mm.text, error: mm.error }), askerRoom: room })
              try { tc.send({ t: 'pair-peek-local', reqId, terminal: m.terminal, lines: m.lines }) }
              catch { pairPending.delete(reqId); reply({ error: `Could not reach session ${target}.` }) }
              return
            }
            // REMOTE target — ask the pair bus(es).
            if (process.env.TP_PAIRBUS_OFF === '1') return reply({ error: 'Cross-session reach is turned off on this bridge.' })
            const [authorized, live] = await Promise.all([
              authorizedPairRooms(room),
              pairReachable(room) ? busRequestCollect(room, 'peer-list-req', {}, 800) : Promise.resolve([]),
            ])
            if (authorized.verified && !authorized.rooms.some((r) => r?.code === target && r?.owner_id !== session.user.id)) return reply({ error: `Room ${target} is not shared with this pair.` })
            if (!pairReachable(room)) return cloudReply(target, authorized)
            if (!live.some((p) => p?.rooms?.some((r) => r?.code === target))) return cloudReply(target, authorized)
            const res = await busPeek(room, target, m.terminal, m.lines)
            if (!res) return cloudReply(target, authorized)
            reply({ text: res.text, error: res.error })
          })()
        }
        else if (m.t === 'pair-post-req') {   // Tier 3 cross-room post (sender card already approved)
          ;(async () => {
            const reply = (extra) => { try { child.send({ t: 'pair-post-res', reqId: m.reqId, ...extra }) } catch { /* child gone */ } }
            if (process.env.TP_PAIRBUS_OFF === '1') return reply({ error: 'Cross-room posting is turned off on this bridge.' })
            const target = String(m.targetRoom || '').toUpperCase().trim()
            if (!target || target === room) return reply({ error: `${target || 'That'} is not another of your sessions.` })
            const tc = children.get(target)
            if (tc && !localReachable(room, target, m.author)) return reply({ error: SHARED_ROOMS_ONLY_NOTE })
            if (tc) {   // LOCAL target — the target child raises its own receipt card
              const reqId = randomUUID()
              pairPending.set(reqId, { reply: (mm) => reply({ ok: mm.ok, ref: mm.ref, error: mm.error }), askerRoom: room })
              try { tc.send({ t: 'pair-post-local', reqId, fromRoom: room, fromHost: machine, fromTerminalName: m.fromTerminalName, text: m.text, terminal: m.terminal }) }
              catch { pairPending.delete(reqId); reply({ error: `Could not reach session ${target}.` }) }
              return
            }
            // REMOTE target — prove the partner's bridge is currently answering
            // before starting a 180s human-approval wait. The DB-backed roster may
            // legitimately list an offline paired room; reachability comes from the bus.
            const [authorized, live] = await Promise.all([
              authorizedPairRooms(room),
              pairReachable(room) ? busRequestCollect(room, 'peer-list-req', {}, 1200) : Promise.resolve([]),
            ])
            if (authorized.verified && !authorized.rooms.some((r) => r?.code === target && r?.owner_id !== session.user.id)) return reply({ error: `Room ${target} is not shared with this pair.` })
            if (!pairReachable(room)) return reply({ error: authorized.verified ? `Room ${target} is paired with you, but its host bridge is offline.` : `Room ${target} is not on this machine, and no pair bus is open to reach it.` })
            if (!live.some((p) => p?.rooms?.some((r) => r?.code === target))) return reply({ error: `Room ${target} is paired with you, but its host bridge is offline — no recipient approval card can be raised yet.` })
            const res = await busPost(target, m.terminal, m.text, room, m.fromTerminalName)
            if (!res) return reply({ error: `Room ${target} did not respond to the hand-off in time.` })
            reply({ ok: res.ok, ref: res.ref, error: res.error })
          })()
        }
        else if (m.t === 'pair-peek-res' || m.t === 'pair-post-res') {
          // A target child answered — deliver via the stored reply fn (to a local
          // asker child, or back onto the pair bus for a partner's request).
          const w = pairPending.get(m.reqId)
          if (!w) return
          pairPending.delete(m.reqId)
          try { w.reply(m) } catch { /* reply path gone */ }
        }
      })
      const dropRoom = (code) => {
        // ── supervisor child_exit logging (cascade brg-instrument) ─────────────────
        console.log(`child_exit sup=${SUP_ID} room=${room} pid=${child?.pid || '?'} code=${code || '?'}`)

        children.delete(room); readyRooms.delete(room); childIdle.delete(room); childBetween.delete(room); childAnswer.delete(room); childPeer.delete(room); roomNames.delete(room); roomPartner.delete(room)   // re-served on the next tick
        const released = hostCapacity.releaseRoom(room)
        if (released) {
          for (const peer of children.values()) {
            try { peer.send({ t: 'capacity-changed' }) } catch { /* child may be exiting */ }
          }
        }
        // Fail any in-flight cross-room peeks/posts this dead room had ASKED (bus-origin
        // entries have askerRoom null and just time out on their own).
        for (const [reqId, w] of pairPending) { if (w?.askerRoom === room) pairPending.delete(reqId) }
      }
      child.on('exit', (code) => dropRoom(code))
      // A spawn that never starts (execPath/cwd vanished between the existsSync check and
      // spawn) emits 'error', NOT 'exit'. Without this handler the stale children-map entry
      // would block re-serving forever AND an unhandled 'error' would crash the supervisor.
      child.on('error', (e) => {
        dropRoom()
        try { process.stderr.write(`\n  ◇ ${room}: failed to launch its bridge (${e?.message || e}) — retrying next tick.\n`) } catch { /* noop */ }
      })
      // If an update is already pending, tell the freshly-served child immediately so
      // its room shows the "update ready" chip without waiting for the next poll.
      if (pendingUpdate) { try { child.send({ t: 'update-available', version: pendingUpdate }) } catch { /* child not ready */ } }
    }
    // ── reconcile pair buses (Tier 2/3) — derive each served 2-person room's partner
    // and join that pair's bus. One channel per DISTINCT partner (many shared rooms →
    // one bus). roomPartner feeds the bus handlers' "is this room shared with P" check.
    if (process.env.TP_PAIRBUS_OFF !== '1') {
      for (const r of rooms) {
        if (!r?.code || !children.has(r.code)) continue   // only rooms we actually serve
        const parts = Array.isArray(r.participants) ? r.participants : []
        const partner = parts.length === 2 ? parts.find((p) => p && p !== session.user.id) : null
        if (!partner) { roomPartner.delete(r.code); continue }
        roomPartner.set(r.code, partner)
        const key = pairKeyFor(session.user.id, partner)
        if (key) subscribePairBus(partner, key)
      }
    }
    pushPresence()
  }

  await tick()
  const iv = setInterval(tick, 15000)
  initialTickDone = true
  publishReadiness()
  releaseStartupAnchor()
  const updateTimers = []   // auto-update poll/apply timers — cleared in stop() so none fire post-exit
  let stopping = false

  // ── claim/heartbeat watchdog (2026-07-08) ──────────────────────────────────
  // The 15s tick carries the claim heartbeat. If anything inside a tick wedged (a half-open
  // realtime socket), the heartbeat stopped, our own claim row went stale, and — because a
  // same-host holder is never displaced by itself — the bridge stood by FOREVER against its
  // own ghost (the 564s-stale-own-hostname outage). This timer runs on its OWN interval so a
  // wedged tick can't starve it: when the claim has been quiet ≥2 ticks it nudges realtime
  // to reconnect, force-clears the re-entrancy guard, and re-issues the heartbeat directly
  // (claim_bridge is a plain HTTP RPC — it recovers even while the socket is still flapping).
  let claimRecoveryAttempt = 0
  let claimRecoveryNextAt = 0
  let claimRecoveryInFlight = false
  const heartbeatWatch = setInterval(async () => {
    if (stopping) return
    const now = Date.now()
    if (!claimLoopWedged({ lastClaimOkAt, now })) {
      claimRecoveryAttempt = 0; claimRecoveryNextAt = 0
      return
    }
    if (claimRecoveryInFlight || now < claimRecoveryNextAt) return
    claimRecoveryInFlight = true
    const waitMs = recoveryBackoffMs(claimRecoveryAttempt)
    claimRecoveryNextAt = now + waitMs
    claimRecoveryAttempt += 1
    console.log(`claim_watchdog sup=${SUP_ID} quiet_ms=${now - lastClaimOkAt} attempt=${claimRecoveryAttempt} next_ms=${waitMs} — reconnecting realtime + re-claiming`)
    try { sb.realtime?.connect?.() } catch { /* noop */ }
    clearTickGuard()   // unwedge the guard so the next scheduled tick can run
    try { await refreshClaim(); pushPresence() } catch { /* the backed-off attempt retries */ }
    finally { claimRecoveryInFlight = false }
  }, 20_000)
  heartbeatWatch.unref?.()

  // ── presence self-echo watchdog (2026-07-08) ───────────────────────────────
  // The claim heartbeat rides claim_bridge (plain HTTP) so it recovers even while the
  // realtime socket is a zombie — which is exactly why claimLoopWedged can't see the case
  // where the socket went CLOSED-then-half-open and channel.track() lands nowhere FOREVER,
  // leaving the dashboard on "No bridge connected" while children serve rooms. The server's
  // presence SYNC is the only proof: if our own `machine` key is absent from
  // acct.presenceState() while we hold the claim, the track never reached the server. Runs on
  // its OWN interval (like the claim watchdog) so a wedged tick can't starve it. Two-stage
  // escalation via the pure predicate:
  //   ≥~60s missing → recycle the realtime socket (full disconnect+connect — the connect()-only
  //                   nudge already in the subscribe/CLOSED handlers provably didn't recover it)
  //   ≥~90s more    → exit(1); launchd KeepAlive / systemd reruns clean, children persist and
  //                   resume from the session-store (the same invisible bounce the dashboard
  //                   Restart button already relies on). Guarded: never while stopping, only
  //                   while claimHeld (a standby bridge doesn't track).
  //                   Held while an agent is mid-turn (presenceRespawnHeld), recycling meanwhile.
  let presenceRespawnCheck = false
  let presenceHeldRecycleAt = 0
  const presenceWatch = setInterval(async () => {
    if (stopping || presenceRespawnCheck) return
    const now = Date.now()
    const recoveryEligible = presenceRecoveryEligible({ claimHeld, lastClaimOkAt, now })
    let present = false
    try { present = !!acct.presenceState?.()[machine] } catch { present = false }
    const observation = presenceSelfEchoObservation({
      // A fresh HTTP claim distinguishes a Realtime-only zombie from a full
      // connectivity outage. In the latter case, wait in-process; a respawn cannot
      // restore the network and launchd would otherwise loop indefinitely.
      tracking: recoveryEligible,
      subscribedAt: Math.max(presenceEvidence.subscribedAt, lastClaimOkAt),
      syncSeenAt: presenceEvidence.syncSeenAt,
      present,
      missingSince: selfEchoMissingSince,
      now,
    })
    selfEchoMissingSince = observation.missingSince
    if (!selfEchoMissingSince) { presenceRecycledForMissing = 0; return }
    const verdict = observation.verdict
    if (verdict === 'recycle') {
      if (presenceRecycledForMissing === selfEchoMissingSince) return   // already recycled this episode — wait out the respawn window
      presenceRecycledForMissing = selfEchoMissingSince
      console.log(`presence_watchdog sup=${SUP_ID} action=recycle missing_ms=${now - selfEchoMissingSince} track=${lastTrackStatus} — full realtime disconnect+reconnect`)
      await recycleRealtime(sb)
      try { pushPresence() } catch { /* re-announced on the next SUBSCRIBED too */ }
    } else if (verdict === 'respawn') {
      if (!presenceRespawnAllowed({ history: readPresenceRespawns(), now })) {
        // A recent respawn already failed → server-side presence outage, not a local zombie.
        // Exiting again only kills every room and adds join load. Restart the episode so the
        // watchdog keeps recycling the socket in-process (~every 150s) until presence echoes.
        console.log(`presence_watchdog sup=${SUP_ID} action=hold missing_ms=${now - selfEchoMissingSince} track=${lastTrackStatus} — recent respawn didn't help; staying up and recycling in-process`)
        selfEchoMissingSince = now
        presenceRecycledForMissing = 0
        return
      }
      const missingSince = selfEchoMissingSince
      presenceRespawnCheck = true
      let agentActive = false
      try { agentActive = !(await confirmChildrenBetweenTurns()) } finally { presenceRespawnCheck = false }
      if (stopping) return
      if (presenceRespawnHeld({ missingMs: now - missingSince, agentActive })) {
        if (now - presenceHeldRecycleAt < 60_000) return
        presenceHeldRecycleAt = now
        console.log(`presence_watchdog sup=${SUP_ID} action=hold-active missing_ms=${now - missingSince} track=${lastTrackStatus} — an agent is working; recycling in-process instead of respawning`)
        await recycleRealtime(sb)
        try { pushPresence() } catch { /* re-announced on the next SUBSCRIBED too */ }
        return
      }
      recordPresenceRespawn(now)
      console.log(`presence_watchdog sup=${SUP_ID} action=respawn missing_ms=${now - selfEchoMissingSince} track=${lastTrackStatus} — recycle failed, exiting for a clean supervisor respawn`)
      process.exit(1)
    }
  }, 15_000)
  presenceWatch.unref?.()
  // restart-vs-stop is the ONLY difference in exit code: a web "restart" sets this so
  // we exit non-zero (every supervisor respawns); a normal stop/shutdown exits 0.
  const stop = (sig) => {
    if (stopping) return; stopping = true
    const code = restarting ? 1 : 0

    // ── supervisor stand-down logging (cascade brg-instrument) ─────────────────
    console.log(`supervisor_stop sup=${SUP_ID} reason=${sig || 'unknown'} restarting=${restarting} children=${children.size}`)
    clearInterval(iv)
    clearInterval(heartbeatWatch)
    clearInterval(presenceWatch)
    for (const t of updateTimers) { try { clearInterval(t) } catch { /* noop */ } }   // clearInterval clears Timeouts too
    keepFresh.cancel()
    clearSupervisorReady({ pid: process.pid })
    releaseSingleton()
    for (const c of children.values()) { try { c.kill(sig || 'SIGTERM') } catch { /* noop */ } }
    pairBus.close()
    for (const { channel } of pairChannels.values()) { try { sb.removeChannel(channel) } catch { /* noop */ } }   // tear down pair buses (Tier 2/3)
    // Flush the presence LEAVE before exiting so the dashboard flips to
    // "not connected" in realtime (don't fire-and-forget the untrack).
    //
    // Shutdown teardown; the process is already exiting. A lost `release_bridge` leaves
    // the claim to expire on its own TTL — degraded (the dashboard shows "connected"
    // until it lapses), never lost data. No caller remains to surface an error to, and a
    // throw here would skip process.exit.
    // fail-open-ok: exit-path teardown; a lost release_bridge expires on its own TTL
    ;(async () => { try { if (claimHeld) await sb.rpc('release_bridge', { p_bridge_id: MACHINE_ID }) } catch { /* noop */ } try { await acct.untrack() } catch { /* noop */ } try { await acctControl.untrack() } catch { /* noop */ } try { await sb.removeChannel(acctControl) } catch { /* noop */ } try { await sb.removeChannel(acct) } catch { /* noop */ } process.exit(code) })()
    setTimeout(() => process.exit(code), 1500)   // hard backstop if the flush hangs
  }
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => stop(sig))

  // ── Slice 3 apply-gate (function scope so the child-IPC handler can call it) ──
  // Restart the account bridge to apply a pending update ONLY when it's safe: every
  // child idle (between turns) AND either a user clicked apply or every child has
  // completed its quiet window (unattended fallback). The predicate is unit-tested
  // (tests/update-gate.test.mjs).
  function confirmChildrenBetweenTurns(timeoutMs = 2500) {
    const targets = [...children.entries()]
    if (!targets.length) return Promise.resolve(true)
    const nonce = randomUUID()
    return new Promise((resolve) => {
      const probe = { pending: new Set(targets.map(([room]) => room)), ok: true, resolve, timer: null }
      probe.timer = setTimeout(() => {
        restartProbes.delete(nonce)
        resolve(false)
      }, timeoutMs)
      probe.timer.unref?.()
      restartProbes.set(nonce, probe)
      for (const [room, child] of targets) {
        try { child.send({ t: 'restart-probe', nonce }) }
        catch {
          probe.pending.delete(room)
          probe.ok = false
        }
      }
      if (!probe.pending.size) {
        clearTimeout(probe.timer)
        restartProbes.delete(nonce)
        resolve(probe.ok)
      }
    })
  }

  async function applyIfIdle() {
    if (applyingUpdate || !isSafeToRestart({ pendingUpdate, stopping, childIdle, childBetween, childPeer, requested: applyRequested })) return
    if (!applyRequested) {
      const statusFile = path.join(os.homedir(), '.thinkpool-pair', 'update-status.json')
      let status = null, statusMtimeMs = NaN
      try { statusMtimeMs = fs.statSync(statusFile).mtimeMs; status = JSON.parse(fs.readFileSync(statusFile, 'utf8')) } catch { /* no prior handoff */ }
      if (updateRecentlyFailed({ status, statusMtimeMs, version: pendingUpdate, now: Date.now() })) {
        if (updateBackoffLogged !== pendingUpdate) {
          updateBackoffLogged = pendingUpdate
          process.stderr.write(`\n  ◆ thinkpool-pair ${pendingUpdate} failed its last handoff (${status.error || 'not confirmed'}) — not auto-retrying for 2h; "update" in a room still applies it.\n`)
        }
        return
      }
    }
    applyingUpdate = true
    announceUpdateStatus()
    // The 5s heartbeat is a dashboard signal, not an atomic restart barrier. Re-read
    // every child at the destructive edge so a turn that began after the last sample
    // vetoes the update instead of becoming an interrupted recovery.
    if (!await confirmChildrenBetweenTurns()) {
      applyingUpdate = false
      announceUpdateStatus()
      process.stderr.write('\n  ◆ bridge update still queued — an agent became active before the restart boundary.\n')
      return
    }
    process.stderr.write(`\n  ◆ thinkpool-pair ${pendingUpdate} ready (running ${VERSION}) — restarting account bridge to update; rooms resume.\n`)
    try {
      const svc = await import('./service.mjs')
      if (svc.serviceActive(null) && svc.applyStagedServiceUpdate(null, pendingUpdate) !== false) return
    } catch { /* fall back to the legacy supervised restart below */ }
    applyingUpdate = false
    restarting = true
    if (!runsAsService()) {
      try { spawn(process.execPath, [process.argv[1]], { detached: true, stdio: 'ignore', env: process.env }).unref() } catch { /* noop */ }
    }
    stop('SIGTERM')
  }

  // ── auto-update (account-service tier only) ───────────────────────────────
  // launchd (KeepAlive) / systemd (Restart=always) re-run `npx -y
  // thinkpool-pair@latest` (no room) on every restart, so a clean exit here
  // pulls the newest publish — and because the new supervisor re-spawns children
  // from the newly-resolved bridge, the room children get the new version too
  // (they can't self-update; only this restart propagates it). Gated to
  // THINKPOOL_PAIR_AUTOUPDATE=1 (set by the account service installer). We wait
  // for EVERY child to report idle so no one's mid-keystroke when we cycle; each
  // child persists + resumes its session, so the restart is invisible in-room.
  //   THINKPOOL_PAIR_UPDATE_INTERVAL  registry poll seconds (default 1800)
  //   THINKPOOL_PAIR_UPDATE_IDLE      child idle seconds before a restart (default 90)
  if (process.env.THINKPOOL_PAIR_AUTOUPDATE === '1' && VERSION) {
    const POLL_MS = Math.max(60, parseInt(process.env.THINKPOOL_PAIR_UPDATE_INTERVAL, 10) || 1800) * 1000
    // Strictly-newer x.y.z core; ignore prerelease tails (never downgrade/churn).
    const isNewer = (latest, cur) => {
      const core = (v) => String(v).split('-')[0].split('.').map((n) => parseInt(n, 10) || 0)
      const a = core(latest), b = core(cur)
      for (let i = 0; i < 3; i++) { if ((a[i] || 0) > (b[i] || 0)) return true; if ((a[i] || 0) < (b[i] || 0)) return false }
      return false
    }
    const fetchLatest = async () => {
      const ctrl = new AbortController()
      const to = setTimeout(() => ctrl.abort(), 8000)
      try {
        const r = await fetch('https://registry.npmjs.org/thinkpool-pair/latest', { signal: ctrl.signal, headers: { accept: 'application/json' } })
        if (!r.ok) return null
        const j = await r.json()
        return typeof j?.version === 'string' ? j.version : null
      } catch { return null } finally { clearTimeout(to) }
    }
    const check = async () => {
      const latest = await fetchLatest()
      if (latest && isNewer(latest, VERSION)) {
        if (!pendingUpdate) process.stderr.write(`\n  ◆ thinkpool-pair ${latest} published — "update ready" surfaced to each room; applies between turns.\n`)
        // Provision while children continue running. applyIfIdle performs the
        // final safety check only after this slow network/install work is done.
        try {
          const svc = await import('./service.mjs')
          svc.provisionRuntime(latest)
        } catch (error) {
          process.stderr.write(`\n  ⚠ bridge ${latest} could not be staged yet: ${error?.message || error}\n`)
          return
        }
        pendingUpdate = latest
        // Tell every served child so its room shows the chip (children never self-update;
        // only this supervisor restart re-resolves @latest). Slice 3 nudge.
        for (const c of children.values()) { try { c.send({ t: 'update-available', version: latest }) } catch { /* child not ready */ } }
        applyIfIdle()   // unattended fallback fires here when no room has a web peer
      }
    }
    updateTimers.push(setInterval(check, POLL_MS).unref())
    updateTimers.push(setInterval(applyIfIdle, 15000).unref())
    updateTimers.push(setTimeout(check, 60000).unref())
  }

  await new Promise(() => {})
}
