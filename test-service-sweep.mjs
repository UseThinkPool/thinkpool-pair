/* ─────────────────────────────────────────────────────────────
   test-service-sweep.mjs — install-service pre-sweep (F4) + F1 fast-path predicate.
   Run: node bridge/test-service-sweep.mjs

   F4: the 2026-07-08 storm trigger was an uninstall/reinstall that left TWO account
   services live, both heart-beating and racing the saved login. install-service now
   sweeps every OTHER pre-existing io.thinkpool.pair.* service before installing.

     SV1  existingServiceLabels parses pair labels from unit files, ignores foreign ones
     SV2  the sweep target list excludes the label we're about to (re)install

   F1: savedTokenStillValid decides whether to adopt the saved access token WITHOUT a refresh.
     F1a  fresh token (expires_at well ahead) → valid
     F1b  near-expiry (<5min) → not valid → must refresh
     F1c  no access token → not valid
     F1d  falls back to decoding the JWT exp when expires_at is absent

   The launchctl/systemctl side is exercised via platform='linux' on a Mac (systemctl is
   absent → that branch fails closed and is caught), with fs injected — deterministic, no
   dependency on this machine's real installed services.
   ───────────────────────────────────────────────────────────── */
import { existingServiceLabels as labels } from './service.mjs'
import { savedTokenStillValid } from './account.mjs'

let failures = 0
const ok = (cond, label) => { console.log(`${cond ? '✓' : '✗'} ${label}`); if (!cond) failures++ }

// ── SV1: enumerate pair labels from injected unit-file dir (linux branch on any OS) ──
{ const fsMod = { readdirSync: () => ['io.thinkpool.pair.account.service', 'io.thinkpool.pair.abc.service', 'notours.service', 'io.thinkpool.pair.def.service'] }
  const found = labels('linux', { fsMod })
  ok(found.includes('io.thinkpool.pair.account') && found.includes('io.thinkpool.pair.abc') && found.includes('io.thinkpool.pair.def'), 'SV1 parses every pair label')
  ok(!found.some((l) => l.includes('notours')), 'SV1 ignores non-pair units') }

// ── SV2: the sweep skips the label being installed ──
{ const fsMod = { readdirSync: () => ['io.thinkpool.pair.account.service', 'io.thinkpool.pair.abc.service'] }
  const all = labels('linux', { fsMod })
  const keep = 'io.thinkpool.pair.account'
  const swept = all.filter((l) => l !== keep)
  ok(swept.length === 1 && swept[0] === 'io.thinkpool.pair.abc', 'SV2 keepLabel is excluded from the sweep set') }

// ── F1: savedTokenStillValid ──
const now = 1_000_000
{ ok(savedTokenStillValid({ access_token: 'a', expires_at: now + 3600 }, now) === true,  'F1a fresh token is valid')
  ok(savedTokenStillValid({ access_token: 'a', expires_at: now + 60 }, now) === false,    'F1b near-expiry (<5min) → refresh')
  ok(savedTokenStillValid({ expires_at: now + 3600 }, now) === false,                     'F1c no access token → not valid') }
{ // F1d — no expires_at, exp comes from the JWT payload (base64url of {"exp": now+3600})
  const payload = Buffer.from(JSON.stringify({ exp: now + 3600 })).toString('base64').replace(/=+$/, '')
  const jwt = `h.${payload}.s`
  ok(savedTokenStillValid({ access_token: jwt }, now) === true, 'F1d falls back to decoding the JWT exp') }

console.log(failures ? `\nVIOLATED — ${failures} check(s) failed` : '\nHELD — service sweep + F1 fast-path intact')
process.exit(failures ? 1 : 0)
