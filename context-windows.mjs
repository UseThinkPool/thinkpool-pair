/* ─────────────────────────────────────────────────────────────
   context-windows — correct the /code context meter for model-specific windows.

   The Claude Agent SDK computes its context-usage meter
   (getContextUsage → { totalTokens, maxTokens, rawMaxTokens, percentage,
   autoCompactThreshold, isAutoCompactEnabled, autocompactSource }) from the
   model STRING it believes it is talking to. When a user bridges a NON-Claude
   model in over an Anthropic-compatible endpoint (ANTHROPIC_BASE_URL — GLM,
   DeepSeek, Kimi, Qwen, … via OpenRouter or a provider's own compat endpoint),
   the SDK's maxTokens is for the WRONG model, so the meter fills at the wrong
   rate and can shoot past 100% (Max, 2026-07-04: GLM-4.6 "runs up to 100 and
   goes past pretty fast").

   On Claude models auto-compaction can also set a lower active window than the
   model's nominal context. When the SDK reports autoCompactThreshold and
   auto-compaction is enabled, measure room usage against that threshold so 100%
   means compaction is due, and mark the ctx with autoCompact:true so surfaces
   label it as progress toward auto-compaction rather than the model's full
   window. This applies only to Claude ids; BYOK models keep their own window.

   This is a DISPLAY-ONLY correction applied on the bridge's EMIT path: we
   override the emitted { max, pct, over } using the real window for the reported
   model id. The SDK's own context management is untouched — no behavior change,
   no racy control request (H42-safe by construction).

   Numbers are the provider-HEADLINED context windows (verified per row below).
   The meter is inherently approximate, so we match what each provider's own docs
   advertise rather than power-of-two token counts.
   ───────────────────────────────────────────────────────────── */

// id substring (case-insensitive) → context window in tokens.
// Ordered MOST-SPECIFIC first (deepseek-v4 before deepseek, glm-5.3 before
// glm-4.6) — first hit wins.
// Sources verified 2026-07-04:
//   glm-4.6      200K — https://openrouter.ai/z-ai/glm-4.6  ·  https://docs.z.ai
//   glm-4.5      128K — https://github.com/zai-org/GLM-4.5 (README)
//   deepseek v3.x 128K — https://api-docs.deepseek.com (deepseek-chat/-reasoner, V3.1)
//   kimi-k2      256K — https://huggingface.co/moonshotai/Kimi-K2-Instruct-0905
//   qwen3-coder  256K — https://huggingface.co/Qwen/Qwen3-Coder-Next (native)
// Rows added 2026-10-26 with the CN preset model-id refresh:
//   glm-5.3      1,000,000 — https://docs.z.ai/guides/llm/glm-5.3 ("a 1M-token context window")
//   deepseek-v4  1,048,576 — https://openrouter.ai/api/v1/models (deepseek-v4.1-flash and
//                deepseek-v4-pro each report 1048576). DeepSeek's own docs state no window;
//                they allow max_tokens up to 393,216, so the old 128K row cannot be right
//                for this generation. TP_CONTEXT_MAX overrides if a direct endpoint differs.
//   kimi-k3      1,048,576 — https://platform.kimi.ai/docs/pricing/chat ("K3 series" context window)
//   minimax-m3   1,000,000 — https://platform.minimax.io/docs/api-reference/text-anthropic-api
const KNOWN_WINDOWS = [
  { match: 'glm-5.3',     max: 1_000_000 },
  { match: 'glm-4.6',     max: 200_000 },
  { match: 'glm-4.5',     max: 128_000 },
  { match: 'deepseek-v4', max: 1_048_576 },
  { match: 'deepseek',    max: 128_000 },
  { match: 'kimi-k3',     max: 1_048_576 },
  { match: 'kimi-k2',     max: 256_000 },
  { match: 'minimax-m3',  max: 1_000_000 },
  { match: 'qwen3-coder', max: 256_000 },
]

// A Claude model id — the ONLY ids whose SDK-reported window we trust verbatim.
// Everything else is a candidate for correction. (Kept broad on purpose: any
// real Claude id matches, so the 1M/200k Claude paths never regress.)
export function isClaudeModel(id) {
  return /claude|anthropic|opus|sonnet|haiku/i.test(String(id || ''))
}

// Look up a corrected window (tokens) for a model id. Returns null if unknown.
export function windowForModel(modelId) {
  const id = String(modelId || '').toLowerCase()
  if (!id) return null
  for (const w of KNOWN_WINDOWS) {
    if (id.includes(w.match)) return w.max
  }
  return null
}

// Parse TP_CONTEXT_MAX (a positive integer token count) from the environment.
// Per-bridge override for models not in the map. null if unset/non-numeric/<=0.
export function envContextMax(env = process.env) {
  const raw = env?.TP_CONTEXT_MAX
  if (raw == null || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null
}

// Convert the SDK's getContextUsage() response into the room's ctx shape.
// For Claude models with auto-compaction enabled, max is the threshold and
// autoCompact:true marks the percentage as progress toward compaction. All
// other cases keep the previous maxTokens / percentage calculation, followed
// by the existing non-Claude BYOK corrections and TP_CONTEXT_MAX override.
export function contextUsageFromSdk(c, env = process.env) {
  if (!c || typeof c !== 'object') return null
  const used = Number.isFinite(Number(c.totalTokens)) ? Number(c.totalTokens) : undefined
  const rawPct = Number(c.percentage)
  const override = envContextMax(env)
  const threshold = Number(c.autoCompactThreshold)
  const autoCompact = override == null
    && isClaudeModel(c.model)
    && c.isAutoCompactEnabled === true
    && Number.isFinite(threshold) && threshold > 0
  const maxTokens = Number(c.maxTokens)
  const max = autoCompact
    ? threshold
    : (Number.isFinite(maxTokens) ? maxTokens : undefined)
  const pct = autoCompact
    ? (Number.isFinite(used) && max > 0
      ? Math.round((used / max) * 100)
      : (Number.isFinite(rawPct) ? Math.round(rawPct) : undefined))
    : (Number.isFinite(rawPct)
      ? Math.round(rawPct)
      : (Number.isFinite(used) && Number.isFinite(max) && max > 0
        ? Math.round((used / max) * 100)
        : undefined))
  const ctx = {
    used,
    max,
    pct,
    model: c.model,
    ...(autoCompact ? { autoCompact: true } : {}),
  }
  return correctContext(ctx, env)
}

// /context control-line copy for a stored ctx. Legacy ctx (no autoCompact)
// keeps the exact old wording; new auto-compact ctx names its progress.
export function contextControlLine(ctx) {
  if (!ctx?.max) return 'Context usage unavailable until the runtime reports a completed turn'
  const used = Number(ctx.used || 0)
  const max = Number(ctx.max)
  const pct = ctx.pct ?? Math.round((used / max) * 100)
  const label = ctx.autoCompact === true ? 'Auto-compact progress' : 'Context'
  return `${label} \u00b7 ${used.toLocaleString('en-US')} / ${max.toLocaleString('en-US')} tokens (${pct}%)`
}

// Correct a normalized ctx object from contextUsageFromSdk().
//
//   raw: { used, max, pct, model }   (any field may be missing)
//   env: process.env-like            (for the TP_CONTEXT_MAX override)
//
// Returns a NEW ctx object. Precedence:
//   1. TP_CONTEXT_MAX override — wins for ANY model (incl. ids not in the map).
//   2. A known non-Claude window from the map.
//   3. Otherwise passthrough — Claude models and unknown ids keep the SDK's max.
// When a correction applies, max is replaced, pct is recomputed and clamped to
// 0..100, and `over: true` is set when used exceeds the corrected window.
// In every case pct is clamped so a lying >100% never reaches the UI.
export function correctContext(raw, env = process.env) {
  if (!raw || typeof raw !== 'object') return raw
  const used = Number(raw.used)
  const override = envContextMax(env)
  // The map fires only for non-Claude ids (point 4: Claude untouched); the
  // env override is explicit and deliberate, so it applies even to Claude.
  const mapped = override == null && !isClaudeModel(raw.model)
    ? windowForModel(raw.model)
    : null
  const correctedMax = override ?? mapped

  if (correctedMax == null) {
    // No correction available. For a NON-Claude model the SDK's max is computed for the
    // wrong model id (it believes it's talking to Claude over ANTHROPIC_BASE_URL) → a %
    // off that wrong max misleads (the GLM-ran-past-100 bug, 2026-07-04). Rather than ship
    // a wrong number, SUPPRESS the meter: return null so the mode row + Session info show
    // nothing / "—" instead. We only display ctx when we know the true window — a Claude
    // id (SDK max trusted), a known-map model (corrected above), or TP_CONTEXT_MAX (override).
    if (!isClaudeModel(raw.model)) return null
    const pct = Number(raw.pct)
    if (Number.isFinite(pct) && pct > 100) return { ...raw, pct: 100, over: true }
    return raw
  }

  const max = correctedMax
  const pct = Number.isFinite(used) && max > 0
    ? Math.min(100, Math.max(0, Math.round((used / max) * 100)))
    : raw.pct
  const over = Number.isFinite(used) && used > max
  return { ...raw, max, pct, over }
}
