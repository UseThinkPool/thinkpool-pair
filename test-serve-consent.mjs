// Unit harness for the room-serve owner-consent decision core (owner-only since 2026-07-06).
// Run: node bridge/test-serve-consent.mjs   (wired into `npm run test:bridge`)
//
// Covers Contract C-CODE-3 invariants that live in bridge logic:
//   1. a non-owner bridge NEVER serves (no grantee path — removed 2026-07-06);
//   2. a stale-401 at the gate never fails OPEN into serving.
import {
  serveDecision, refusalMessage,
  supervisorServes, supervisorRoomsToStop, fetchServeRow, gateFailAction,
} from './serve-consent.mjs'
import { readFileSync } from 'node:fs'

let pass = 0, fail = 0
const ok = (cond, msg) => { if (cond) { pass++; console.log(`  ok  ${msg}`) } else { fail++; console.error(`  FAIL ${msg}`) } }

const OWNER = 'owner-uuid-0000'
const STRANGER = 'stranger-uuid-2'

// ── serveDecision (owner-ONLY — no grantee branch) ───────────────────────────
ok(serveDecision({ ownerId: OWNER, myUid: OWNER }).serve === true, 'owner serves')
ok(serveDecision({ ownerId: OWNER, myUid: OWNER }).reason === 'owner', 'owner reason=owner')
ok(serveDecision({ ownerId: OWNER, myUid: STRANGER }).serve === false, 'non-owner REFUSED (no grant path)')
ok(serveDecision({ ownerId: OWNER, myUid: STRANGER }).reason === 'not-owner', 'non-owner reason=not-owner')
ok(serveDecision({ ownerId: null, myUid: OWNER }).reason === 'unknown-room', 'no owner resolved → unknown-room refuse')
ok(serveDecision({ ownerId: OWNER, myUid: null }).reason === 'no-identity', 'anon (no uid) refused, reason=no-identity')

// ── supervisorServes (account discovery: owner-ONLY, Contract C-CODE-2) ──────
ok(supervisorServes({ ownerId: OWNER, myUid: OWNER }) === true, 'supervisor serves a room it OWNS')
ok(supervisorServes({ ownerId: STRANGER, myUid: OWNER }) === false, 'supervisor does NOT serve a foreign room (was the grantee path; removed)')
ok(supervisorServes({ ownerId: OWNER, myUid: STRANGER }) === false, 'a non-owner login serves nothing it does not own')
ok(supervisorServes({ ownerId: null, myUid: null }) === false, 'no identity → serves nothing')
ok(supervisorServes({ ownerId: OWNER, myUid: OWNER, closedAt: '2026-07-18T09:00:00Z' }) === false, 'owner does NOT serve a closed room')

// A successful active-room discovery is authoritative for child retirement.
// Closed, deleted, and transferred rooms are all absent from the active-owned set.
const rooms = [
  { code: 'ACTIVE', owner_id: OWNER, closed_at: null },
  { code: 'CLOSED', owner_id: OWNER, closed_at: '2026-07-18T09:00:00Z' },
  { code: 'FOREIGN', owner_id: STRANGER, closed_at: null },
]
const stale = supervisorRoomsToStop({ rooms, childRooms: ['ACTIVE', 'CLOSED', 'FOREIGN', 'DELETED'], myUid: OWNER })
ok(JSON.stringify(stale) === JSON.stringify(['CLOSED', 'FOREIGN', 'DELETED']), 'reconcile retires closed, transferred, and deleted children')

// Wiring proof: account discovery itself must ask PostgREST only for active rows
// and must run the pure reconciliation helper after a successful read.
const accountSource = readFileSync(new URL('./account.mjs', import.meta.url), 'utf8')
ok(/\.is\('closed_at', null\)/.test(accountSource), 'account discovery filters closed_at IS NULL')
ok(/supervisorRoomsToStop\(\{ rooms, childRooms: children\.keys\(\)/.test(accountSource), 'account tick reconciles existing children')

// ── refusalMessage ───────────────────────────────────────────────────────────
ok(/not signed in/.test(refusalMessage({ room: 'ABC', name: null, reason: 'no-identity' })), 'no-identity refusal mentions sign-in')
ok(/another person/.test(refusalMessage({ room: 'ABC', name: 'Max room', reason: 'not-owner' })), 'not-owner refusal names the owner-only rule')
ok(!/grant/.test(refusalMessage({ room: 'ABC', name: 'Max room', reason: 'not-owner' })), 'not-owner refusal does NOT mention the removed grant path')

// ── fetchServeRow error classification (DEFECT 1: stale-401 must NOT fail open) ─
// The gate refreshes the token first; a 401 that survives the refresh means auth is
// definitively dead → REFUSE. A 5xx / transport reject is an availability blip → fail OPEN.
const withFetch = async (impl, fn) => {
  const orig = globalThis.fetch
  globalThis.fetch = impl
  try { return await fn() } finally { globalThis.fetch = orig }
}
const ARGS = { supabaseUrl: 'https://x.supabase.co', anonKey: 'anon', token: 'tok', room: 'ABC' }
const grab = async () => { try { return { row: await fetchServeRow(ARGS) } } catch (e) { return { err: e } } }

await withFetch(async () => ({ ok: false, status: 401, json: async () => ({}) }), async () => {
  const { err } = await grab()
  ok(err && err.authHard === true, 'stale-401 → fetchServeRow throws authHard=true')
  ok(err && gateFailAction(err) === 'refuse', 'gateFailAction(401) → refuse (a stale token never fails open)')
})
await withFetch(async () => ({ ok: false, status: 403, json: async () => ({}) }), async () => {
  const { err } = await grab()
  ok(err && gateFailAction(err) === 'refuse', 'gateFailAction(403) → refuse')
})
await withFetch(async () => ({ ok: false, status: 503, json: async () => ({}) }), async () => {
  const { err } = await grab()
  ok(err && err.authHard === false, '5xx → fetchServeRow throws authHard=false')
  ok(err && gateFailAction(err) === 'fail-open', 'gateFailAction(5xx) → fail-open (availability)')
})
await withFetch(async () => { throw new Error('ECONNREFUSED') }, async () => {
  const { err } = await grab()
  ok(err && !err.authHard, 'transport reject → not authHard')
  ok(err && gateFailAction(err) === 'fail-open', 'gateFailAction(transport reject) → fail-open')
})
await withFetch(async () => ({ ok: true, status: 200, json: async () => ([{ owner_id: OWNER, name: 'R' }]) }), async () => {
  const { row } = await grab()
  ok(row && row.ownerId === OWNER, 'refreshed-ok → fetch returns the owner row')
  ok(row && row.grantUid === undefined, 'fetchServeRow no longer returns a grantUid (column dropped)')
  ok(row && serveDecision({ ownerId: row.ownerId, myUid: OWNER }).serve === true, 'refreshed-ok → owner serves')
  ok(row && serveDecision({ ownerId: row.ownerId, myUid: STRANGER }).serve === false, 'refreshed-ok → non-owner still refused')
})

console.log(`\n  serve-consent: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
