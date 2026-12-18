/* ─────────────────────────────────────────────────────────────
   test-auth-atomic.mjs — atomic auth.json persistence (2026-07-08).
   Run: node bridge/test-auth-atomic.mjs

   The 2026-07-08 outage: a restart landed mid-rotation and the saved login came back
   DEAD. Part of that class is a torn write — a crash/kill during fs.writeFileSync leaves
   a truncated, unparseable auth.json, which loadAuth() reads as null → "not linked" →
   bricked. saveAuth now writes a sibling temp file, fsyncs it, and renames OVER auth.json
   (atomic on one filesystem), so a reader always sees a WHOLE file — old or new, never half.

     AA1  round-trips refresh_token / access_token / email
     AA2  persists expires_at (drives the F1 "skip refresh while valid" path)
     AA3  leaves no *.tmp litter behind
     AA4  a saved file is ALWAYS complete JSON — hammered reads during rewrites never tear
     AA5  a session without a refresh_token is a no-op (never clobbers a good file)

   HOME is a fresh temp dir set BEFORE import — the real ~/.thinkpool-pair is never touched.
   ───────────────────────────────────────────────────────────── */
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-auth-atomic-'))
process.env.HOME = TMP
process.env.USERPROFILE = TMP

const { saveAuth, loadAuth, markAuthReconnectRequired } = await import('./auth-store.mjs')

const DIR = path.join(TMP, '.thinkpool-pair')
const AUTH = path.join(DIR, 'auth.json')
let failures = 0
const ok = (cond, label) => { console.log(`${cond ? '✓' : '✗'} ${label}`); if (!cond) failures++ }
const exp = Math.floor(Date.now() / 1000) + 3600

// ── AA1 / AA2: round-trip + expires_at ──
saveAuth({ refresh_token: 'rt-1', access_token: 'at-1', expires_at: exp, user: { email: 'me@x.z' } })
{ const a = loadAuth()
  ok(a?.refresh_token === 'rt-1' && a?.access_token === 'at-1', 'AA1 refresh + access token round-trip')
  ok(a?.email === 'me@x.z', 'AA1 email round-trip')
  ok(a?.expires_at === exp, 'AA2 expires_at persisted (F1 fast-path input)') }

// ── AA3: no temp litter ──
{ const litter = fs.readdirSync(DIR).filter((f) => f.includes('.tmp'))
  ok(litter.length === 0, `AA3 no *.tmp files left behind (saw ${litter.length})`) }

// ── AA4: every read during a rewrite storm is complete JSON (rename atomicity) ──
{ let torn = 0, reads = 0
  const reader = setInterval(() => {
    reads++
    try { const raw = fs.readFileSync(AUTH, 'utf8'); JSON.parse(raw) } catch { torn++ }
  }, 0)
  for (let i = 0; i < 400; i++) saveAuth({ refresh_token: `rt-${i}`, access_token: `at-${i}`, expires_at: exp, user: { email: 'me@x.z' } })
  await new Promise((r) => setTimeout(r, 20))
  clearInterval(reader)
  ok(torn === 0, `AA4 no torn reads across ${reads} interleaved reads / 400 rewrites (saw ${torn})`)
  ok(loadAuth()?.refresh_token === 'rt-399', 'AA4 final value is the last write') }

// ── AA5: a refresh-token-less session is a no-op, never clobbers a good file ──
{ saveAuth({ refresh_token: 'keeper', access_token: 'ka', expires_at: exp })
  saveAuth({ access_token: 'no-refresh' })   // must be ignored
  ok(loadAuth()?.refresh_token === 'keeper', 'AA5 a session without refresh_token does not clobber') }

// ── AA6: terminal auth truth is durable, and a successful relink clears it ──
{ ok(markAuthReconnectRequired('refresh_token_not_found') === true, 'AA6 terminal auth failure is recorded')
  const disconnected = loadAuth()
  ok(disconnected?.reconnect_required === true && disconnected?.reconnect_error_code === 'refresh_token_not_found', 'AA6 launcher can read reconnect-required truth')
  saveAuth({ refresh_token: 'relinked', access_token: 'fresh', expires_at: exp })
  ok(!loadAuth()?.reconnect_required && loadAuth()?.refresh_token === 'relinked', 'AA6 successful relink clears the marker') }

try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* noop */ }
console.log(failures ? `\nVIOLATED — ${failures} check(s) failed` : '\nHELD — auth.json persistence is atomic')
process.exit(failures ? 1 : 0)
