// Bridge-side reap of a cleanly-closed structured lane's code_terminals row.
//
// Spec: docs/specs/2026-07-04-structured-terminal-durability.md §Bridge-side reap.
//
// WHY this exists: the row-reap on a clean structured close (endStructured / MCP
// close_terminal) used to be CLIENT-executed only — it ran in whichever browser tab
// caught the transient `term-exit` broadcast (room.jsx #205). Close a lane while no fresh
// tab is listening (stale / asleep) → the broadcast evaporates → a permanent dormant ghost
// row (three hand-deleted 2026-07-04/05). The bridge is the ONE authoritative witness of a
// clean structured close, so it reaps the row ITSELF — the client reap is kept as the
// fallback for old bridges and for the fast-tab case.
//
// Extracted from bridge.mjs (which has top-level side effects and can't be unit-imported)
// so the reap DECISION + REST shape are testable with an injected fetch — same pattern as
// serve-consent.mjs. bridge.mjs wraps this, closing over its live codeAuthToken /
// shuttingDown state.
//
// RLS: `code_terminals_member_delete` permits DELETE to any member of the parent code
// session; the bridge serves as the room owner or an authed grantee (codeAuthToken), so it
// qualifies. Anon bridges (no token) skip — the client reap covers them.
//
// Scope guard: NEVER reap while shuttingDown — a late cleanupFlowLanes timer firing during
// teardown / stand-down / restart must not delete rows. Dormant lanes across a restart are
// the feature, not the leak.

/**
 * @returns {Promise<{reaped: boolean, reason: 'ok'|'shutdown'|'anon'|'no-id'|'error', error?: string, status?: number}>}
 *   Never throws — best-effort; the client reap (#205) is the fallback.
 */
export async function reapTerminalRow ({ id, token, supabaseUrl, anonKey, shuttingDown = false, fetchImpl = fetch, onFailure } = {}) {
  const fail = (outcome) => {
    try { onFailure?.(outcome) } catch { /* observability must not break a close */ }
    return outcome
  }
  if (shuttingDown) return { reaped: false, reason: 'shutdown' }
  if (!token)       return { reaped: false, reason: 'anon' }
  if (!id)          return { reaped: false, reason: 'no-id' }
  try {
    // A terminal at the 50k transcript cap cannot archive + cascade-delete inside
    // the authenticated role's ordinary 8s statement timeout. The member-authorized
    // RPC scopes a longer timeout to this one cleanup operation; a raw REST DELETE
    // timed out and left the row as a cross-device dormant ghost (8TMX546Q).
    const response = await fetchImpl(`${supabaseUrl}/rest/v1/rpc/delete_code_terminal`, {
      method: 'POST',
      headers: {
        apikey: anonKey,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ p_terminal: id }),
    })
    // fetch resolves for HTTP failures. A 401/500 did not reap the row and must
    // stay visible to the fire-and-forget caller as a failed best-effort cleanup.
    if (!response?.ok) {
      let detail = ''
      try { detail = String(await response.text()).slice(0, 240) } catch { /* no body */ }
      return fail({
        reaped: false,
        reason: 'error',
        error: `HTTP ${response?.status ?? 'unknown'}${response?.statusText ? ` ${response.statusText}` : ''}${detail ? `: ${detail}` : ''}`,
        status: response?.status,
      })
    }
    return { reaped: true, reason: 'ok' }
  } catch (e) {
    return fail({ reaped: false, reason: 'error', error: e?.message })
  }
}
