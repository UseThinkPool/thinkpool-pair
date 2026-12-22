// Public model-price resolver for the bridge's usage ledger.
// Runtime model catalogs tell us what ran, but not what a provider bills for
// it. LiteLLM maintains a public catalog; cache its validated data locally and
// persist the resolved rate beside each turn. A failed refresh never blocks a
// turn or drops token accounting.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const CATALOG_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json'
const CACHE_TTL_MS = 24 * 60 * 60 * 1000
const CACHE_MAX_BYTES = 4 * 1024 * 1024
const cachePath = () => process.env.TP_MODEL_PRICE_CACHE || path.join(process.env.TP_PAIR_ROOT || path.join(os.homedir(), '.thinkpool-pair'), 'model-prices.json')

// First-party runtimes remain priced while offline or before the catalog loads.
const FALLBACKS = Object.freeze({
  'gpt-5.6-sol': { input: 5, cached: 0.5, output: 30 },
  'gpt-5.6-terra': { input: 2.5, cached: 0.25, output: 15 },
  'gpt-5.6-luna': { input: 1, cached: 0.1, output: 6 },
  'gpt-5.4': { input: 2.5, cached: 0.25, output: 15 },
  'gpt-5.4-mini': { input: 0.75, cached: 0.075, output: 4.5 },
  'gpt-5.4-nano': { input: 0.2, cached: 0.02, output: 1.25 },
  'claude-opus-5-6': { input: 4, cached: 0.2, output: 20 },
  'claude-opus-5-5': { input: 4, cached: 0.2, output: 20 },
  'claude-opus-5': { input: 5, cached: 0.5, output: 25 },
  'claude-opus-4-8': { input: 5, cached: 0.5, output: 25 },
  'claude-fable-5-2': { input: 8, cached: 0.2, output: 40 },
  'claude-fable-5-1': { input: 10, cached: 0.25, output: 50 },
  'claude-fable-5': { input: 10, cached: 1, output: 50 },
  'claude-sonnet-5-6': { input: 2, cached: 0.1, output: 10 },
  'claude-sonnet-5-5': { input: 2, cached: 0.1, output: 10 },
  'claude-sonnet-5': { input: 2, cached: 0.2, output: 10 },
  'claude-haiku-5-5': { input: 0.1, cached: 0.01, output: 0.5 },
  'claude-haiku-4-5': { input: 1, cached: 0.1, output: 5 },
  'glm-5.2': { input: 1.4, cached: 0.26, output: 4.4 },
  'glm-4.6': { input: 0.6, cached: 0.11, output: 2.2 },
})

function cleanRate(raw) {
  // Catalog rates are per token; normalize at the persistence boundary so a
  // decimal like 0.0000001 does not become 0.09999999999999999 in Settings.
  const perMillion = (value) => Math.round(Number(value) * 1_000_000 * 1_000_000) / 1_000_000
  const input = perMillion(raw?.input_cost_per_token)
  const output = perMillion(raw?.output_cost_per_token)
  const cached = perMillion(raw?.cache_read_input_token_cost ?? raw?.cache_read_input_tokens_cost)
  if (!Number.isFinite(input) || input < 0 || !Number.isFinite(output) || output < 0) return null
  return { input, output, cached: Number.isFinite(cached) && cached >= 0 ? cached : null }
}

export function modelPriceKeys(model) {
  const raw = String(model || '').trim()
  if (!raw) return []
  const withoutMarker = raw.replace(/\[[^\]]+\]/g, '')
  const withoutPrefix = withoutMarker.replace(/^[^:/]+:/, '')
  const tail = withoutPrefix.includes('/') ? withoutPrefix.slice(withoutPrefix.lastIndexOf('/') + 1) : withoutPrefix
  return [...new Set([raw, withoutMarker, withoutPrefix, tail].filter(Boolean))]
}

function readCache() {
  try {
    const file = cachePath()
    if ((Number(fs.statSync(file).size) || 0) > CACHE_MAX_BYTES) return null
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed?.models && typeof parsed.models === 'object' ? parsed : null
  } catch { return null }
}

function writeCache(models) {
  try {
    const file = cachePath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ fetchedAt: Date.now(), models }), { mode: 0o600 })
  } catch { /* cache is opportunistic */ }
}

export function rateFromCatalog(model, models) {
  for (const key of modelPriceKeys(model)) {
    const rate = cleanRate(models?.[key])
    if (rate) return rate
  }
  for (const key of modelPriceKeys(model)) {
    const fallback = FALLBACKS[key.toLowerCase()]
    if (fallback) return fallback
  }
  return null
}

export function createModelPriceResolver({ fetchImpl = globalThis.fetch } = {}) {
  let cached = readCache()
  let refresh = null
  const refreshCatalog = async () => {
    if (refresh) return refresh
    refresh = (async () => {
      let timer
      try {
        const controller = new AbortController()
        timer = setTimeout(() => controller.abort(), 4_000)
        const response = await fetchImpl(CATALOG_URL, { signal: controller.signal })
        if (!response?.ok) return cached?.models || null
        const models = await response.json()
        if (!models || typeof models !== 'object') return cached?.models || null
        cached = { fetchedAt: Date.now(), models }
        writeCache(models)
        return models
      } catch { return cached?.models || null }
      finally { clearTimeout(timer); refresh = null }
    })()
    return refresh
  }
  return async (model) => {
    const current = rateFromCatalog(model, cached?.models)
    if (current) return { ...current, source: cached?.models ? 'litellm-cache' : 'bridge-fallback' }
    const stale = !cached || (Date.now() - Number(cached.fetchedAt || 0)) > CACHE_TTL_MS
    const models = stale ? await refreshCatalog() : cached?.models
    const rate = rateFromCatalog(model, models)
    return rate ? { ...rate, source: models ? 'litellm' : 'bridge-fallback' } : null
  }
}

export const priceForModel = createModelPriceResolver()
