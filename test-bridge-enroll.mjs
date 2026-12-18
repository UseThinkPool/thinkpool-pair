/* ─────────────────────────────────────────────────────────────
   test-bridge-enroll.mjs — per-bridge enrollment + revoke contract (cross-bridge P2).
   Run: node bridge/test-bridge-enroll.mjs

   Guards the Phase B wiring in account.mjs. The RPC behavior itself is proven
   LIVE against the remote by scripts/_p2-bridges-smoke.mjs; this file pins the
   CLIENT contract so a refactor can't silently drop enrollment or revocation
   handling (the same source-grep discipline as test-auto-update's C7):

     E1  the supervisor enrolls its STABLE machine id every tick body, before the claim
     E2  enrollment passes label + version and is time-boxed
     E3  reason='revoked' surfaces a stand-down message exactly once (transition-gated)
     E4  reason='foreign' points at the bridge-id re-enroll path
     E5  claim_bridge still rides MACHINE_ID (a restart re-affirms, never orphans)
     E6  presence/readiness still ride the per-boot BRIDGE_ID (C7 stays intact)
     E7  revocation ENFORCEMENT is server-side (claim_bridge), not client-only:
         the client must not gate serving on the enroll result
   ───────────────────────────────────────────────────────────── */
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const acct = fs.readFileSync(fileURLToPath(new URL('./account.mjs', import.meta.url)), 'utf8')
let failures = 0
const ok = (cond, label) => { console.log(`${cond ? '✓' : '✗'} ${label}`); if (!cond) failures++ }

// E1 — tick body enrolls before claiming.
const tickStart = acct.indexOf('const tickBody = async () => {')
const claimCall = acct.indexOf('if (!(await refreshClaim()))', tickStart)
const enrollCall = acct.indexOf('await refreshEnrollment()', tickStart)
ok(tickStart > -1 && enrollCall > tickStart && claimCall > enrollCall,
  'E1 the tick enrolls its machine id before the claim')

// E2 — labeled, versioned, time-boxed enrollment of the STABLE id.
ok(/enroll_bridge', \{ p_bridge_id: MACHINE_ID, p_label: bridgeLabel\(\), p_version: VERSION \}/.test(acct) &&
   /10_000, 'enroll_bridge'\)/.test(acct),
  'E2 enroll_bridge(MACHINE_ID, label, version) is time-boxed')

// E3/E4 — revocation + foreign-id surfaces, transition-gated so they log once.
const enrollFn = acct.slice(acct.indexOf('const refreshEnrollment'), acct.indexOf('const refreshClaim'))
ok(/reason === 'revoked'/.test(enrollFn) && /revoked from your thinkpool account/.test(enrollFn) && /lastEnrollReason/.test(enrollFn),
  "E3 reason='revoked' logs a stand-down notice once per transition")
ok(/reason === 'foreign'/.test(enrollFn) && /bridge-id/.test(enrollFn),
  "E4 reason='foreign' points at the bridge-id re-enroll path")

// E5 — the claim rides the stable machine id.
ok(/claim_bridge', \{ p_bridge_id: MACHINE_ID/.test(acct) && /release_bridge', \{ p_bridge_id: MACHINE_ID/.test(acct),
  'E5 claim/release_bridge ride MACHINE_ID (stable across restarts)')

// E6 — presence/readiness still ride the per-boot generation id.
ok(/const BRIDGE_ID = randomUUID\(\)/.test(acct) &&
   /const full = \{ name: machine, bridgeId: BRIDGE_ID,/.test(acct) && /trackPresence\(publicAccountPresence\(full\)\)/.test(acct) &&
   /supervisorPresenceEchoed\(acct\.presenceState\?\.\(\), machine, BRIDGE_ID, VERSION\)/.test(acct),
  'E6 presence + readiness keep the per-boot BRIDGE_ID (C7 intact)')

// E7 — enforcement is server-side: the standby branch keys off refreshClaim(),
// never off the enroll result. The enroll call must be awaited-but-unchecked.
ok(!/if \(!\(await refreshEnrollment/.test(acct) && !/refreshEnrollment\(\)\)/.test(acct.slice(enrollFn ? acct.indexOf('const refreshEnrollment') : 0)),
  'E7 serving is gated by the claim, not by the enroll result (server-side enforcement)')

console.log(failures ? `\nVIOLATED — ${failures} check(s) failed` : '\nHELD — bridge enrollment wired for P2')
process.exit(failures ? 1 : 0)
