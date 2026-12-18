/* ─────────────────────────────────────────────────────────────
   switch-provider.mjs — validation for the per-lane provider-switch
   wire request (`provider-switch` on the room channel).

   The bridge handler (bridge.mjs) owns AUTH (supabase.getUser + room
   participation) and the actual RESPAWN (teardown-without-reap +
   reopen under the same terminal id with the new provider env). This
   module owns the decidable part — pure, no bridge state, no supabase —
   so the validation branches are unit-testable in isolation:

     V1  missing provider id            → ok:false error:'missing provider'
     V2  unknown id (not registered)    → ok:false error:'unknown provider'
     V3  valid + actually changes       → ok:true  noop:false
     V4  valid but same as current      → ok:true  noop:true  (UI guarantees a
                                          change, but we stay correct + idempotent
                                          if it ever sends a no-op)

   The built-in Anthropic path is internally `provider: null` (omitted on
   the announce), but the wire sends the literal `'anthropic'`. Both mean
   the default Claude env, so `null` ↔ `'anthropic'` is a SAME-provider
   (no-op) switch. resolveProviderEnv (providers.mjs) treats them the same.

   Spec: docs/specs/2026-07-05-provider-switch.md (wire contract LOCKED;
   this module must NOT change the request/reply field names or shapes).
   ───────────────────────────────────────────────────────────── */

export const BUILTIN_PROVIDER = 'anthropic'

/**
 * Normalize a provider id so the built-in default (`null`, undefined, or the
 * literal 'anthropic') collapses to a single canonical value. Used by the
 * no-op check: switching a lane whose current provider is null (the default
 * path) to 'anthropic' is NOT a real change.
 * @param {string|null|undefined} p
 * @returns {string}
 */
export function effectiveProvider(p) {
  return (!p || p === BUILTIN_PROVIDER) ? BUILTIN_PROVIDER : String(p)
}

/**
 * Validate a provider-switch request's provider field.
 *
 * @param {{provider: string, currentProvider?: string|null, registeredIds?: string[]}} input
 * @returns {{ok: true, noop: boolean} | {ok: false, error: string}}
 */
export function validateProviderSwitch({ provider, currentProvider, registeredIds }) {
  const id = String(provider ?? '').trim()
  if (!id) return { ok: false, error: 'missing provider' }

  const known = id === BUILTIN_PROVIDER ||
    (Array.isArray(registeredIds) && registeredIds.includes(id))
  if (!known) return { ok: false, error: 'unknown provider' }

  const noop = effectiveProvider(id) === effectiveProvider(currentProvider)
  return { ok: true, noop }
}

/**
 * WHAT KIND of switch is this? The pure half of the provider-switch handler, so the
 * three-way choice is testable without booting a bridge (Max, 2026-07-09).
 *
 *   'noop'     — same provider; nothing to do.
 *   'in-place' — a different registry row on the SAME endpoint + key (two models on
 *                one z.ai account). Only ANTHROPIC_MODEL differs, so the live session
 *                just setModel()s and KEEPS ITS CONTEXT. Requires a model to switch to.
 *   'respawn'  — a genuinely different endpoint or key. Fresh agent, transcript kept,
 *                recap carried. This is the only case that costs the user their context.
 *
 * `sameEnv` is supplied by the caller (providers.mjs `sameProviderEnv`) rather than
 * imported, so this module stays free of registry/disk state — the whole point of it.
 * A same-env target with NO configured model falls back to 'respawn': openStructured
 * would then seed the model from the target's env, which an in-place setModel cannot do.
 *
 * @param {{provider:string, currentProvider?:string|null, sameEnv:boolean, targetModel?:string|null}} input
 * @returns {{action:'noop'|'in-place'|'respawn', restarted:boolean}}
 */
export function providerSwitchPlan({ provider, currentProvider, sameEnv, targetModel }) {
  if (effectiveProvider(provider) === effectiveProvider(currentProvider)) {
    return { action: 'noop', restarted: false }
  }
  if (sameEnv && targetModel) return { action: 'in-place', restarted: false }
  return { action: 'respawn', restarted: true }
}
