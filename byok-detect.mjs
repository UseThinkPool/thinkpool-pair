/* ─────────────────────────────────────────────────────────────
   byok-detect — "paste a key → pick a model" for the bridge menu.
   thinkpool Code is structured-only (Anthropic Messages API). That format
   has become the de-facto standard for agentic coding: Anthropic, Z.ai/GLM,
   DeepSeek, Moonshot/Kimi and MiniMax all serve it natively (each base
   below live-probed 2026-07-10: POST <base>/v1/messages → 401 auth error,
   i.e. the path exists), and LM Studio / llama.cpp serve it on localhost.
   The holdouts are OpenAI + Google — those need a translation gateway
   (LiteLLM etc.). NOTE OpenRouter's native /v1/messages serves ANTHROPIC
   MODELS ONLY (live-probed 2026-07-09, see src/lib/providers.js) — it is
   not a GPT/Gemini path, despite what this file used to claim.
   A bare OpenAI/Gemini/Groq key is DETECTED so we can guide the user to
   a gateway instead of failing silently.
   Spec: docs/specs/2026-06-28-byok-only-two-tier-pivot.md (addendum)
   ───────────────────────────────────────────────────────────── */

// Providers whose endpoint speaks the Anthropic Messages API → usable directly
// in structured mode. `base` is what we set as ANTHROPIC_BASE_URL; `models` is
// the model-list endpoint; `auth` is how the model-list call authenticates.
// A wrong/moved `models` URL degrades gracefully — fetchModels() returns []
// and the menu falls back to a free-text model prompt.
export const ANTHROPIC_COMPATIBLE = {
  anthropic: {
    name:   'Anthropic',
    base:   'https://api.anthropic.com',
    models: 'https://api.anthropic.com/v1/models',
    auth:   'x-api-key',
  },
  openrouter: {
    name:   'OpenRouter (Anthropic models)',
    base:   'https://openrouter.ai/api',
    models: 'https://openrouter.ai/api/v1/models',
    auth:   'bearer',
  },
  zai: {
    name:   'Z.ai — GLM',
    base:   'https://api.z.ai/api/anthropic',
    models: 'https://api.z.ai/api/paas/v4/models',
    auth:   'bearer',
  },
  deepseek: {
    name:   'DeepSeek',
    base:   'https://api.deepseek.com/anthropic',
    models: 'https://api.deepseek.com/models',
    auth:   'bearer',
  },
  moonshot: {
    name:   'Moonshot — Kimi',
    base:   'https://api.moonshot.ai/anthropic',
    models: 'https://api.moonshot.ai/v1/models',
    auth:   'bearer',
  },
  minimax: {
    name:   'MiniMax',
    base:   'https://api.minimax.io/anthropic',
    models: 'https://api.minimax.io/v1/models',
    auth:   'bearer',
  },
}

// Key-prefix → provider. `compatible: true` means it works directly; false
// means we detected it but it needs a gateway (different wire format).
// Keep the most specific prefixes first (sk-ant- / sk-or- before sk-).
// Undetectable-by-prefix but directly compatible: DeepSeek + Moonshot keys are
// bare `sk-…` (indistinguishable from OpenAI — gatewayHint names the escape),
// Z.ai keys are `<hex>.<secret>` with no stable prefix. Those route via the
// dashboard's provider presets (src/lib/providers.js BRIDGE_PROVIDER_PRESETS)
// or the manual-endpoint path instead.
const PREFIXES = [
  ['sk-ant-', 'anthropic',  true,  'Anthropic'],
  ['sk-or-',  'openrouter', true,  'OpenRouter'],
  ['AIza',    'google',     false, 'Google Gemini'],
  ['gsk_',    'groq',       false, 'Groq'],
  ['pplx-',   'perplexity', false, 'Perplexity'],
  ['xai-',    'xai',        false, 'xAI (Grok)'],
  ['fw_',     'fireworks',  false, 'Fireworks'],
  ['sk-',     'openai',     false, 'OpenAI'],   // generic sk- LAST (after sk-ant-/sk-or-)
]

// Detect the provider from a pasted key. Returns { id, name, compatible }.
export function detectProvider(key) {
  const k = String(key || '').trim()
  if (!k) return { id: 'unknown', name: 'unknown', compatible: false }
  for (const [prefix, id, compatible, name] of PREFIXES) {
    if (k.startsWith(prefix)) return { id, name, compatible }
  }
  return { id: 'unknown', name: 'unknown', compatible: false }
}

// Fetch the model-id list for an Anthropic-compatible provider. Handles both
// OpenAI-shape ({ data: [{ id }] }) and Google-shape ({ models: [{ name }] }).
// Returns [] on any failure (caller falls back to a free-text model prompt).
export async function fetchModels({ modelsUrl, key, auth }) {
  const headers = auth === 'x-api-key'
    ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
    : { Authorization: `Bearer ${key}` }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 12_000)
  try {
    const r = await fetch(modelsUrl, { headers, signal: ctrl.signal, redirect: 'error' })
    if (!r.ok) return []
    const data = await r.json()
    const raw = Array.isArray(data?.data) ? data.data
              : Array.isArray(data?.models) ? data.models
              : []
    return raw
      .map((m) => String(m.id || m.name || '').replace(/^models\//, ''))
      .filter(Boolean)
  } catch {
    return []
  } finally {
    clearTimeout(timer)
  }
}

// The friendly message shown when a detected key isn't directly usable.
// Honest scope (2026-07-10): OpenRouter's native /v1/messages is Anthropic-
// models-only, so it is NOT the "any model" escape hatch for a GPT/Gemini key —
// a translation gateway is. And a bare sk- key might not be OpenAI at all:
// DeepSeek and Moonshot/Kimi keys share the prefix and DO work directly.
export function gatewayHint(name) {
  const skAmbiguity = name === 'OpenAI'
    ? ' (If that key is actually DeepSeek or Moonshot/Kimi — they also start with sk- — it works directly: pick that provider in the dashboard’s LLM providers panel instead.)'
    : ''
  return `That key looks like ${name}. thinkpool Code runs on the Anthropic Messages API — the format Claude, GLM, DeepSeek, Kimi, MiniMax and local models (LM Studio, llama.cpp) all speak natively — but that provider doesn't, so the key can't be used directly. Route it through your own gateway (e.g. LiteLLM) instead.${skAmbiguity}`
}
