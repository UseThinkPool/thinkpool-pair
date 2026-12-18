/* rotation-lock.mjs — cross-machine token-rotation lease (cross-bridge P1).
   Spec: docs/specs/2026-08-24-cross-bridge-seamless-sessions.md §2 Phase A.

   The F3 file lock (~/.thinkpool-pair/refresh.lock) serializes rotation across
   PROCESSES on one machine. Two machines can still race when they share one token
   file (a synced TP_PAIR_ROOT, or the P2 transition window) — and the loser's
   rotation revokes the whole token family. This adds a second, Supabase-side lease
   held through the rotation RPCs (a TTL row lock — pg_advisory_lock can't be used
   over pooled PostgREST connections, where each query may land on a different
   session).

   Philosophy identical to the file lock: a lock we cannot manage must NEVER block
   a genuine refresh — every transport/RPC failure fails OPEN (returns true /
   swallows), degrading to file-lock-only, which is today's shipped behavior.
   Independent per-bridge logins (P2) make the two-machine race structurally
   impossible; this lease is defense-in-depth for shared-token deployments. */

export const CROSS_ROTATION_TTL_SEC = 45

// Returns true when this caller may rotate (lease acquired or already ours).
// Any failure — no client, no holder id, RPC error, network — returns true (fail open).
export async function acquireCrossRotationLock({ sb, holder, ttlSec = CROSS_ROTATION_TTL_SEC } = {}) {
  if (!sb?.rpc || !holder) return true
  try {
    const { data, error } = await sb.rpc('acquire_rotation_lock', { p_holder: holder, p_ttl_sec: ttlSec })
    if (error) return true
    return data === true
  } catch { return true }
}

// Always resolves. Releasing a lease we do not hold is a no-op server-side.
// The write's `{error}` is observed (and logged, so a rejected release is not
// invisible) but a release failure never blocks the rotation — R7 dataflow.
export async function releaseCrossRotationLock({ sb, holder, log = (m) => process.stderr.write(`\n  ◇ rotation-lock: ${m}\n`) } = {}) {
  if (!sb?.rpc || !holder) return
  try {
    const { error } = await sb.rpc('release_rotation_lock', { p_holder: holder })
    if (error) log(`release failed (never blocks): ${error?.message || error}`)
  } catch { /* never block on release */ }
}

// Build the dep pair refreshAccountSession consumes. Returns null when no live
// client is available, so callers can pass `deps.crossLock = crossRotationLock(sb, id)`
// unconditionally and the no-op case degenerates cleanly.
export function crossRotationLock(sb, holder) {
  if (!sb?.rpc || !holder) return null
  return {
    acquire: () => acquireCrossRotationLock({ sb, holder }),
    release: () => releaseCrossRotationLock({ sb, holder }),
  }
}
