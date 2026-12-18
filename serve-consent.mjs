// Room-serve owner consent — decision core (pure) + row fetch.
//
// Spec: docs/specs/2026-07-06-remove-cross-person-serve.md (Contract C-CODE-3, evolved).
// A room is served by its OWNER's bridge ONLY. No cross-person serving, no grantee
// path (removed 2026-07-06 — the cross-person grant was a recipe for the wrong-session
// fuckery). The owner's own bridge on a second machine is handled by the per-account
// claim_bridge, not here. Pairing stays read-only (peer peek across the pair).
//
// This module holds ONLY pure, order-independent decisions (unit-tested in
// bridge/test-serve-consent.mjs) plus a single network helper. The wiring — where the
// gate runs — lives in bridge.mjs. Keeping the logic pure is the
// feedback_code_seed_order_independent discipline: no decision depends on live
// channel/session state, so every branch is testable off-wire.
//
// LIMITATION (documented): enforcement is in-bridge. A bridge OLDER than this version
// may still honor a grant — there is no server-side wire-level lock. The set_serve_grant
// RPC + serve_grant_uid column were dropped server-side in the same 2026-07-06 migration,
// so even an old bridge can no longer READ a grant (the column is gone) and will refuse
// as a non-owner. That closes the bypass.

import { pairCli } from './command-guidance.mjs'

// serveDecision — may THIS bridge serve THIS room?
//   ownerId : code_sessions.owner_id (uuid | null)
//   myUid    : this bridge's authed user id (uuid | null)   — null when the bridge is anon
// Returns { serve, reason }:
//   reason 'owner'       — myUid owns the room (the only serve path)
//   reason 'no-identity' — bridge has no authed uid → refuse (no anon serve path)
//   reason 'not-owner'   — authed, but not the owner → refuse
//   reason 'unknown-room'— no owner_id resolved (row missing / RLS-hidden) → refuse
export function serveDecision ({ ownerId, myUid }) {
  if (!myUid) return { serve: false, reason: 'no-identity' }
  if (!ownerId) return { serve: false, reason: 'unknown-room' }
  if (myUid === ownerId) return { serve: true, reason: 'owner' }
  return { serve: false, reason: 'not-owner' }
}

// supervisorServes — the account supervisor's per-row discovery decision: may this
// login auto-serve THIS discovered room? True iff the login OWNS the room. This is the
// defense-in-depth per-row check behind the supervisor's owner-only `.eq(owner_id, me)`
// query — a broad RLS row (owned OR merely participant) must still resolve to OWNED
// before a child is spawned. Contract C-CODE-2 (owner-only).
export function supervisorServes ({ ownerId, myUid, closedAt = null }) {
  if (!myUid) return false
  return ownerId === myUid && !closedAt
}

// supervisorRoomsToStop — reconcile the long-lived child map after a SUCCESSFUL
// discovery read. Closing, deleting, or transferring a room removes it from the
// active-owned result set; any existing child for that room must be retired even
// when the best-effort `session-deleted` realtime broadcast was missed.
//
// This stays pure so a transient discovery failure can be handled by the caller:
// account.mjs invokes it only after Supabase returned without an error. On a failed
// fetch the existing children stay alive and the next tick retries.
export function supervisorRoomsToStop ({ rooms, childRooms, myUid }) {
  const activeOwned = new Set((rooms || [])
    .filter((room) => supervisorServes({
      ownerId: room?.owner_id,
      myUid,
      closedAt: room?.closed_at,
    }))
    .map((room) => room.code)
    .filter(Boolean))
  return [...(childRooms || [])].filter((code) => !activeOwned.has(code))
}

// fetchServeRow — read the room's owner with whatever identity the bridge holds
// (authed token → RLS returns the row if the user is a member; anon → empty). THROWS on
// a non-OK response or a transport error. The thrown error carries `.authHard` so the
// caller can tell the two apart (Contract C-CODE-3 invariant 2, hardened 2026-07-05):
//   - 401/403 (authHard === true) → auth is DEFINITIVELY bad (dead/expired token). The
//     caller REFUSES: a stale access token must never fail OPEN into serving, or the gate
//     is bypassed in the common case (stored tokens expire ~1h). The caller refreshes the
//     token BEFORE the gate, so a 401 here means the refresh also failed → genuinely unauthed.
//   - 5xx / genuine fetch() reject (authHard === false) → availability failure. The caller
//     fails OPEN (never strand a user on a flaky network / a Supabase blip).
// A clean HTTP response that simply yields no row is NOT a throw — it returns
// { ownerId: null } and the caller refuses (unknown room).
export async function fetchServeRow ({ supabaseUrl, anonKey, token, room }) {
  const headers = { apikey: anonKey }
  if (token) headers.Authorization = `Bearer ${token}`
  const r = await fetch(
    `${supabaseUrl}/rest/v1/code_sessions?select=owner_id,name&code=eq.${encodeURIComponent(room)}`,
    { headers },
  )
  if (!r.ok) {
    const err = new Error(`code_sessions fetch ${r.status}`)
    err.status = r.status
    err.authHard = r.status === 401 || r.status === 403
    throw err
  }
  const rows = await r.json()
  const row = Array.isArray(rows) ? rows[0] : null
  return {
    ownerId: row?.owner_id ?? null,
    name: row?.name ?? null,
  }
}

// gateFailAction — pure classifier for a THROWN fetchServeRow error at the boot gate.
// 'refuse'    — auth is definitively bad (401/403 after a token refresh); do NOT fail open.
// 'fail-open' — an availability error (5xx, offline, transport reject); serve rather than
//               strand a user on a flaky fetch. This is the ONLY fail-open path.
export function gateFailAction (err) {
  return err?.authHard ? 'refuse' : 'fail-open'
}

// refusalMessage — the human-facing stderr line when a bridge refuses to serve.
export function refusalMessage ({ room, name, reason }) {
  const label = name ? `"${name}"` : '(unnamed)'
  if (reason === 'no-identity') {
    return `\n  ◇ Refusing to serve room ${room} — this bridge is not signed in.\n` +
      `    A room is served only by its owner's bridge. Sign in first:  ${pairCli('login')}\n`
  }
  return `\n  ◇ Refusing to serve room ${room} ${label} — it is owned by another person; only their bridge serves it.\n` +
    `    Pairing gives you a read-only view across the pair, not hosting rights. There is no override.\n`
}
