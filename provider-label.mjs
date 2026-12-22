/* provider-label.mjs — safe, non-secret provider labels.

   The registry row's `provider` field is a display label, never an endpoint.
   Keep this lookup host-exact: a look-alike hostname such as
   `openrouter.ai.evil.com` must not inherit OpenRouter's label, and an unknown
   custom host stays null so the browser falls back to the name the person
   already chose. No hostname is ever reflected back into the label. */

export const KNOWN_PROVIDER_HOSTS = Object.freeze({
  'openrouter.ai': 'OpenRouter',
  'api.deepseek.com': 'DeepSeek',
  'api.z.ai': 'z.ai',
  'api.moonshot.ai': 'Moonshot',
  'api.minimax.io': 'MiniMax',
  'api.anthropic.com': 'Anthropic',
})

export function normalizeProviderLabel(value) {
  if (value == null) return null
  let out = ''
  for (const ch of String(value)) {
    const code = ch.codePointAt(0)
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) continue
    out += ch
  }
  const cleaned = out.trim().slice(0, 60).trim()
  return cleaned || null
}

/** Exact parsed-hostname match. Never substring matching. */
export function providerLabelFromHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase()
  if (!host) return null
  return Object.hasOwn(KNOWN_PROVIDER_HOSTS, host) ? KNOWN_PROVIDER_HOSTS[host] : null
}

export function providerLabelFromBaseUrl(baseUrl) {
  try {
    return providerLabelFromHost(new URL(String(baseUrl)).hostname)
  } catch {
    return null
  }
}

/** Saved label wins; otherwise a known exact host; otherwise null. */
export function resolveProviderLabel({ provider, baseUrl } = {}) {
  return normalizeProviderLabel(provider) || providerLabelFromBaseUrl(baseUrl) || null
}
