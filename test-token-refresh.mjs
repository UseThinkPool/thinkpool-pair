/* ─────────────────────────────────────────────────────────────
   test-token-refresh.mjs — contract checks for the account-bridge
   JWT keepalive (account.mjs scheduleTokenRefresh). Run:
     node bridge/test-token-refresh.mjs

   Guards the invariant that fixes the 2026-06-17 "No bridge connected
   while sessions are running" bug: the account supervisor authenticates
   its realtime PRESENCE socket with the account JWT, which Supabase
   Realtime deauths at `exp` (~1h). The supervisor MUST keep that token
   fresh and push it to the live socket, or presence silently dies.

     R1  a refresh tick rotates the token and re-arms
     R2  the fresh access token is handed to realtime (setAuth)
     R3  onRefreshed fires with the rotated session (persist + re-track)
     R4  a transient refresh failure does NOT crash and keeps the old token
     R5  cancel() stops further refreshes
     R6  delay math: refresh ahead of expiry, floor 30s, forceMs overrides
   ───────────────────────────────────────────────────────────── */
import { accountRefreshNeedsReconnect, authedClientWithRetry, scheduleTokenRefresh } from './account.mjs'

let failures = 0
const ok = (cond, label) => { console.log(`${cond ? '✓' : '✗'} ${label}`); if (!cond) failures++ }

// Inject a DISK-FREE refresh so these tests exercise the SCHEDULER only (rotation cadence,
// setAuth propagation, backoff-on-failure). The default refresh (refreshAccountSession) reads
// ~/.thinkpool-pair and takes a cross-process lock — that path is covered, on a temp HOME, by
// test-refresh-lock.mjs. Keeping it out here means R1–R6 never touch real credentials.
const fakeRefresh = async (sb, rt) => {
  const { data, error } = await sb.auth.refreshSession({ refresh_token: rt })
  if (error || !data?.session) return null
  return { session: data.session, adopted: false }
}

// A fake supabase client: records setAuth calls; refreshSession hands back a
// freshly-rotated session each call (or throws when `boom` is set).
function fakeSb({ boom = false } = {}) {
  let n = 0
  const setAuthCalls = []
  return {
    _setAuthCalls: setAuthCalls,
    realtime: { setAuth: (t) => setAuthCalls.push(t) },
    auth: {
      refreshSession: async ({ refresh_token }) => {
        if (boom) return { data: null, error: new Error('network down') }
        n += 1
        return { data: { session: {
          access_token: `access-${n}`,
          refresh_token: `refresh-${n}`,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          _from: refresh_token,
        } }, error: null }
      },
    },
  }
}

// R1–R3: a successful tick rotates + propagates everywhere.
{
  const sb = fakeSb()
  const refreshed = []
  const h = scheduleTokenRefresh({
    sb,
    session: { access_token: 'access-0', refresh_token: 'refresh-0', expires_at: Math.floor(Date.now() / 1000) + 3600 },
    onRefreshed: (s) => refreshed.push(s),
    refresh: fakeRefresh,
  })
  await h._tick()
  ok(refreshed.length === 1, 'R1 one refresh tick produced one rotation')
  ok(sb._setAuthCalls.length === 1 && sb._setAuthCalls[0] === 'access-1', 'R2 fresh access token handed to realtime.setAuth')
  ok(refreshed[0]?.access_token === 'access-1' && refreshed[0]?.refresh_token === 'refresh-1', 'R3 onRefreshed got the rotated session')
  // a second tick must use the NEWLY rotated refresh token, not the original.
  await h._tick()
  ok(refreshed[1]?._from === 'refresh-1', 'R1 second tick refreshes with the rotated token (not the stale one)')
  h.cancel()
}

// R4: a transient failure is swallowed — no throw, no setAuth, no rotation.
{
  const sb = fakeSb({ boom: true })
  const refreshed = []
  const h = scheduleTokenRefresh({
    sb,
    session: { access_token: 'access-0', refresh_token: 'refresh-0', expires_at: Math.floor(Date.now() / 1000) + 3600 },
    onRefreshed: (s) => refreshed.push(s),
    retryMs: 50,
    refresh: fakeRefresh,
  })
  let threw = false
  try { await h._tick() } catch { threw = true }
  ok(!threw, 'R4 a failed refresh does not throw')
  ok(refreshed.length === 0 && sb._setAuthCalls.length === 0, 'R4 failed refresh leaves token + presence untouched')
  h.cancel()
}

// R5: cancel() prevents any further refresh work.
{
  const sb = fakeSb()
  const refreshed = []
  const h = scheduleTokenRefresh({
    sb,
    session: { access_token: 'access-0', refresh_token: 'refresh-0', expires_at: Math.floor(Date.now() / 1000) + 3600 },
    onRefreshed: (s) => refreshed.push(s),
    refresh: fakeRefresh,
  })
  h.cancel()
  await h._tick()
  ok(refreshed.length === 0, 'R5 cancel() stops refreshes (post-cancel tick is a no-op)')
}

// R6: the scheduler fires on its OWN timer (not just manual _tick), and forceMs
// overrides the expiry-based delay. Session expiry is ~1h out, so any auto-fire
// inside ~1.4s proves forceMs (1100ms) is the interval actually in effect.
// (arm() floors delays at 1000ms as an anti-busy-loop guard, so forceMs must be
//  ≥ that floor — 40ms would just clamp to 1000ms.)
{
  const sb = fakeSb()
  let fired = 0
  const h = scheduleTokenRefresh({
    sb,
    session: { access_token: 'a', refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 3600 },
    onRefreshed: () => { fired += 1 },
    forceMs: 1100,
    refresh: fakeRefresh,
  })
  await new Promise((r) => setTimeout(r, 1500))
  h.cancel()
  ok(fired >= 1, `R6 scheduler auto-fires on forceMs interval, overriding expiry (saw ${fired} in 1500ms @1100ms)`)
}

// R7: only terminal Supabase Auth codes request an explicit account reconnect.
{
  ok(accountRefreshNeedsReconnect({ code: 'refresh_token_not_found' }), 'R7 a missing refresh token requires reconnect')
  ok(accountRefreshNeedsReconnect({ code: 'refresh_token_already_used' }), 'R7 a revoked refresh token requires reconnect')
  ok(accountRefreshNeedsReconnect({ code: 'session_not_found' }), 'R7 a deleted session requires reconnect')
  ok(!accountRefreshNeedsReconnect({ code: 'request_timeout' }), 'R7 request timeout remains retryable')

  const reconnects = []
  const h = scheduleTokenRefresh({
    sb: fakeSb(),
    session: { access_token: 'a', refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 3600 },
    refresh: async () => ({ session: null, error: { code: 'refresh_token_not_found' } }),
    onReconnectRequired: (error) => reconnects.push(error.code),
  })
  await h._tick()
  await h._tick()
  h.cancel()
  ok(reconnects.length === 1 && reconnects[0] === 'refresh_token_not_found', 'R7 repeated terminal failures announce reconnect once')
}

// R8: transient failures keep retrying without painting the account disconnected.
{
  const reconnects = []
  const h = scheduleTokenRefresh({
    sb: fakeSb(),
    session: { access_token: 'a', refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 3600 },
    refresh: async () => ({ session: null, error: { code: 'request_timeout' } }),
    onReconnectRequired: (error) => reconnects.push(error.code),
  })
  await h._tick()
  h.cancel()
  ok(reconnects.length === 0, 'R8 transient refresh failures do not request reconnect')
}

// R9: startup stops backing off once disk truth says a fresh login is required.
{
  let waited = 0
  const result = await authedClientWithRetry('url', 'key', {
    attempt: async () => ({ reconnectRequired: true }),
    load: () => ({ refresh_token: 'revoked', reconnect_required: true }),
    wait: async () => { waited += 1 },
  })
  ok(result?.reconnectRequired === true && waited === 0, 'R9 terminal startup auth failure returns immediately for relink')
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
