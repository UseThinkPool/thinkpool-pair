/* ─────────────────────────────────────────────────────────────
   test-claim-watchdog.mjs — startup-retry (F2) + heartbeat-watchdog (2026-07-08).
   Run: node bridge/test-claim-watchdog.mjs

   Two product bugs from the 2026-07-08 recurrence:
     • withTimeout — a wedged realtime socket must not freeze a Supabase call (and the
       tick awaiting it) forever. The old tick could hang, leaving the re-entrancy guard
       stuck true, the heartbeat dead, and the bridge standing by against its own stale row.
     • claimLoopWedged — the pure trigger the watchdog uses to detect that wedge + self-heal.
     • authedClientWithRetry (F2) — startup refresh failure retries IN-PROCESS with backoff
       and NEVER exits, so launchd KeepAlive can't respawn-storm us. Returns null only when
       genuinely not linked (no saved token), which the caller turns into a clean exit(0).

     WT1  withTimeout resolves a fast promise
     WT2  withTimeout rejects when the promise never settles
     CW1  claimLoopWedged: fresh=false, stale=true
     F2a  transient failures retry with backoff, then succeed — never throws
     F2b  no saved token → returns null immediately (not linked), no retries
     F2c  persistent failure with a token → retries to the cap, returns null, never throws/exits

   Deps are injected, so no disk + no network. HOME is still redirected as a backstop.
   ───────────────────────────────────────────────────────────── */
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-watchdog-'))
process.env.HOME = TMP
process.env.USERPROFILE = TMP

const { withTimeout, claimLoopWedged, authedClientWithRetry } = await import('./account.mjs')

let failures = 0
const ok = (cond, label) => { console.log(`${cond ? '✓' : '✗'} ${label}`); if (!cond) failures++ }

// ── WT: withTimeout ──
{ const v = await withTimeout(Promise.resolve(42), 1000, 'fast')
  ok(v === 42, 'WT1 withTimeout resolves a fast promise') }
{ let threw = false
  // withTimeout unref's its timer (correct in prod — it must never hold the process open);
  // this bare test has nothing else on the loop, so add a ref'd keepalive spanning the wait.
  const keepAlive = setInterval(() => {}, 20)
  try { await withTimeout(new Promise(() => {}), 60, 'hang') } catch { threw = true }
  clearInterval(keepAlive)
  ok(threw, 'WT2 withTimeout rejects a promise that never settles') }

// ── CW: claimLoopWedged ──
{ const now = 1_000_000
  ok(claimLoopWedged({ lastClaimOkAt: now - 10_000, now }) === false, 'CW1 recent claim → not wedged')
  ok(claimLoopWedged({ lastClaimOkAt: now - 45_000, now }) === true,  'CW1 ≥40s quiet → wedged') }

// ── F2a: retry with backoff then succeed ──
{ const waits = []
  const wait = async (ms) => { waits.push(ms) }        // record backoff, don't actually sleep
  let n = 0
  const attempt = async () => { n++; return n >= 3 ? { sb: {}, session: { id: 's' } } : null }
  const load = () => ({ refresh_token: 'present' })    // a saved login exists → keep retrying
  let threw = false, res
  try { res = await authedClientWithRetry('u', 'k', { attempt, load, wait }) } catch { threw = true }
  ok(!threw, 'F2a never throws while retrying')
  ok(res?.session?.id === 's', 'F2a eventually returns the authed client')
  ok(n === 3, 'F2a retried until success (3 attempts)')
  ok(waits.length === 2 && waits[0] === 15_000 && waits[1] === 30_000, `F2a backoff was 15s,30s (saw ${waits})`) }

// ── F2b: not linked → return null with no retries ──
{ let n = 0
  const attempt = async () => { n++; return null }
  const load = () => null                              // no saved token → genuinely not linked
  let onRetry = 0
  const res = await authedClientWithRetry('u', 'k', { attempt, load, wait: async () => {}, onRetry: () => onRetry++ })
  ok(res === null, 'F2b not linked → returns null')
  ok(n === 1 && onRetry === 0, 'F2b did not retry (no login to wait for)') }

// ── F2c: persistent failure with a token → retries to the cap, returns null, no throw ──
{ let n = 0, onRetry = 0
  const attempt = async () => { n++; return null }
  const load = () => ({ refresh_token: 'present' })
  let threw = false, res
  try { res = await authedClientWithRetry('u', 'k', { attempt, load, wait: async () => {}, onRetry: () => onRetry++, maxAttempts: 3 }) } catch { threw = true }
  ok(!threw, 'F2c never throws (no exit storm)')
  ok(res === null, 'F2c returns null after the attempt cap')
  ok(n === 3 && onRetry === 2, `F2c tried 3× with 2 backoffs (saw attempts=${n} retries=${onRetry})`) }

try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* noop */ }
console.log(failures ? `\nVIOLATED — ${failures} check(s) failed` : '\nHELD — startup retry + watchdog trigger intact')
process.exit(failures ? 1 : 0)
