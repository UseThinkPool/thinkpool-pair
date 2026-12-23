/* ─────────────────────────────────────────────────────────────
   switch-runtime.mjs — validation for the per-lane runtime-switch
   wire request (`runtime-switch` on the room channel).

   Sibling of switch-provider.mjs (docs/specs/2026-07-05-provider-switch.md,
   contract LOCKED and untouched). The provider switch moves a lane between
   Anthropic-compatible registry rows WITHIN the claude runtime; this module
   moves a lane BETWEEN runtimes (claude ↔ codex ↔ hermes ↔ antigravity) — the escape hatch
   for a lane whose runtime died (the 2026-08 Codex plan expiry: the lane,
   its transcript, and its worktree are fine; only the runtime is unusable).

   The bridge handler (bridge.mjs) owns AUTH, lane-state guards (flow/review
   lanes keep their runtime), and the RESPAWN (teardown-without-reap +
   reopen under the same terminal id, fresh runtime adapter, recap carried).
   This module owns the decidable part — pure, no bridge state — so the
   branches are unit-testable in isolation:

     R1  missing/unknown runtime          → ok:false error:'unknown runtime'
     R2  claude + unknown provider        → ok:false error:'unknown provider'
     R3  non-claude + provider given      → ok:false error:'provider not applicable'
     R4  same runtime + same provider     → ok:true  noop:true
     R5  same runtime, different provider → ok:false error:'same runtime — use provider switch'
                                          (this event is CROSS-runtime only; a
                                          same-runtime provider move goes through
                                          the existing provider-switch wire)
     R6  valid cross-runtime              → ok:true  noop:false

   Provider semantics on a claude target are IDENTICAL to provider-switch:
   omitted / 'anthropic' = built-in default; any other id must be registered.
   `model` passes through unvalidated here (hermes exact ACP id, e.g.
   `nous:z-ai/glm-5.2`); the runtime adapter owns resolving it — a bad id
   fails at turn time with the adapter's own error, which is the same failure
   surface a Hermes lane opened with that id would have.

   Spec: docs/specs/2026-08-24-runtime-switch-inplace.md
   ───────────────────────────────────────────────────────────── */

import { BUILTIN_PROVIDER, effectiveProvider } from './switch-provider.mjs'

// Also announced to the room as `runtimeSwitchTargets`, so a client offers a target
// only when the bridge serving that room accepts it.
export const RUNTIME_SWITCH_RUNTIMES = Object.freeze(['claude', 'codex', 'hermes', 'antigravity'])

/**
 * Validate a runtime-switch request. `currentRuntime`/`currentProvider` describe
 * the lane being switched (bridge state); `registeredIds` is the provider
 * registry (also bridge state) — everything else comes off the wire.
 *
 * @param {{runtime?: string, provider?: string|null, currentRuntime?: string|null, currentProvider?: string|null, registeredIds?: string[]}} input
 * @returns {{ok: true, noop: boolean} | {ok: false, error: string}}
 */
export function validateRuntimeSwitch({ runtime, provider, currentRuntime, currentProvider, registeredIds }) {
  const target = String(runtime ?? '').trim()
  if (!RUNTIME_SWITCH_RUNTIMES.includes(target)) return { ok: false, error: 'unknown runtime' }

  const sameRuntime = target === (currentRuntime || 'claude')

  if (target !== 'claude' && provider != null && provider !== '') {
    return { ok: false, error: 'provider not applicable' }
  }

  if (target === 'claude' && provider != null && provider !== '') {
    const known = provider === BUILTIN_PROVIDER ||
      (Array.isArray(registeredIds) && registeredIds.includes(provider))
    if (!known) return { ok: false, error: 'unknown provider' }
  }

  if (sameRuntime) {
    if (target !== 'claude') return { ok: true, noop: true }
    const noop = effectiveProvider(provider) === effectiveProvider(currentProvider)
    if (noop) return { ok: true, noop: true }
    return { ok: false, error: 'same runtime — use provider switch' }
  }

  return { ok: true, noop: false }
}

/**
 * The respawn payload openStructured should be re-opened with. Decides, purely,
 * which carried fields SURVIVE a cross-runtime switch: the new runtime owns its
 * model, model catalog, effort, and command catalog — inheriting the old
 * runtime's values would label the lane with a model it cannot run (the
 * respawnStructured `glm-4.6` lesson, one runtime further out).
 *
 * @param {{runtime: string, provider?: string|null, model?: string|null}} target
 * @returns {{runtime: string, provider: string|null, model: string|null}}
 */
export function runtimeSwitchTarget({ runtime, provider, model } = {}) {
  const rt = String(runtime ?? '').trim()
  const providerId = rt === 'claude' && provider && provider !== BUILTIN_PROVIDER ? String(provider) : null
  return {
    runtime: rt,
    provider: providerId,
    // model passes only for runtimes whose adapter takes an exact id (hermes);
    // codex/claude/antigravity seed from their own catalogs/config, never an inherited id.
    model: rt === 'hermes' && model ? String(model) : null,
  }
}
