// Runtime-aware model routing for Flow and ordinary room cascades.
// Pure over the supplied environment/catalog so the bridge never sends a model slug
// that the selected runtime did not advertise.

const CLAUDE_TIERS = {
  scaffold: 'sonnet',
  feature: 'opus',
  fix: 'opus',
  review: 'opus',
}

const CODEX_SCAFFOLD = ['gpt-5.6-luna', 'gpt-5.4-mini', 'gpt-5.3-codex-spark']
const CODEX_BALANCED = ['gpt-5.6-terra', 'gpt-5.4']
const HERMES_REVIEW = ['nous:anthropic/claude-sonnet-4.6', 'nous:anthropic/claude-sonnet-4.5', 'nous:anthropic/claude-sonnet-4']
const HERMES_MODEL_ALIASES = Object.freeze({
  fable: 'nous:anthropic/claude-fable-5',
})

export function normalizeFlowRuntime(runtime, fallback = null) {
  if (runtime === 'claude' || runtime === 'codex' || runtime === 'hermes') return runtime
  return fallback === 'claude' || fallback === 'codex' || fallback === 'hermes' ? fallback : null
}

export function modelCatalogValues(catalog = []) {
  return new Set((Array.isArray(catalog) ? catalog : []).map((model) => (
    typeof model === 'string' ? model : model?.value || model?.slug
  )).filter(Boolean))
}

const exactHermesModelId = (value) => /^[A-Za-z0-9._-]+:[A-Za-z0-9._-]+\/[A-Za-z0-9._:/-]+$/.test(value)
const exactNousModelId = (value) => /^nous:/i.test(value) && exactHermesModelId(value)

const expandHermesModelAlias = (value) => {
  const named = HERMES_MODEL_ALIASES[value.toLowerCase()]
  if (named) return named
  if (/^glm[-_.]/i.test(value)) return `nous:z-ai/${value.toLowerCase()}`
  const shorthand = value.match(/^([^:/]+):([^/]+)$/)
  if (!shorthand) return value
  const provider = shorthand[1].toLowerCase() === 'zai' ? 'z-ai' : shorthand[1].toLowerCase()
  return `nous:${provider}/${shorthand[2]}`
}

/**
 * Resolve a Hermes model for any bridge opener. A Hermes parent has a live ACP
 * catalog and remains strict. Other runtimes may use a full id or unambiguous
 * shorthand; the child session acknowledges session/set_model before inference.
 * Omitting a model intentionally selects the isolated Hermes profile default.
 */
export function resolveHermesOpenModel(model, catalog = [], { strictCatalog = false } = {}) {
  const requested = String(model || '').trim()
  if (!requested) return { ok: true, model: undefined, validatedBy: 'default' }
  const values = [...modelCatalogValues(catalog)]
  if (values.includes(requested) && exactNousModelId(requested)) return { ok: true, model: requested, validatedBy: 'catalog' }

  const expanded = expandHermesModelAlias(requested)
  const normalized = (value) => String(value).toLowerCase().replace(/[^a-z0-9]+/g, '')
  const requestedKey = normalized(expanded).replace(/^nous/, '')
  const aliases = values.filter((value) => normalized(value).replace(/^nous/, '') === requestedKey)
  if (aliases.length === 1 && exactNousModelId(aliases[0])) return { ok: true, model: aliases[0], validatedBy: 'catalog' }
  if (strictCatalog && values.length) return { ok: false, error: `Could not open a Hermes terminal on ${JSON.stringify(requested)} — that model is not in this session's ACP catalog.` }
  if (!exactNousModelId(expanded)) return { ok: false, error: `Could not resolve Hermes model ${JSON.stringify(requested)}. thinkpool Hermes only routes through Nous Portal; use a full ACP model ID such as "nous:z-ai/glm-5.2".` }
  return { ok: true, model: expanded, validatedBy: 'child-runtime' }
}

function firstVisible(candidates, catalog) {
  const visible = modelCatalogValues(catalog)
  for (const candidate of candidates) if (visible.has(candidate)) return candidate
  if (candidates === CODEX_SCAFFOLD) {
    for (const model of visible) if (/spark/i.test(model)) return model
  }
  return undefined
}

function firstVisibleMatching(catalog, patterns) {
  const visible = modelCatalogValues(catalog)
  for (const pattern of patterns) for (const model of visible) if (pattern.test(model)) return model
  return undefined
}

export function flowLaneModelFor({ sliceType, runtime = 'claude', catalog = [], env = process.env } = {}) {
  if (normalizeFlowRuntime(runtime, 'claude') === 'codex') {
    const override = env.TP_FLOW_CODEX_LANE_MODEL
    if (override === 'inherit') return undefined
    if (override) return modelCatalogValues(catalog).has(override) ? override : undefined
    return firstVisible(sliceType === 'scaffold' ? CODEX_SCAFFOLD : CODEX_BALANCED, catalog)
  }
  if (normalizeFlowRuntime(runtime, 'claude') === 'hermes') {
    const override = env.TP_FLOW_HERMES_LANE_MODEL
    const visible = modelCatalogValues(catalog)
    if (override === 'inherit') return undefined
    if (override) return visible.has(override) ? override : undefined
    if (sliceType === 'review') return firstVisible(HERMES_REVIEW, catalog)
      || firstVisibleMatching(catalog, [/terra/i, /sonnet/i, /balanced/i])
    if (sliceType === 'scaffold') return firstVisibleMatching(catalog, [/(?:luna|mini)/i])
    return firstVisibleMatching(catalog, [/terra/i, /(?:luna|mini)/i])
  }
  const override = env.TP_FLOW_CLAUDE_LANE_MODEL || env.TP_FLOW_LANE_MODEL
  if (override === 'inherit') return undefined
  if (override) return override
  return CLAUDE_TIERS[sliceType] || 'opus'
}

export function flowConductorModelFor({ runtime = 'claude', originModel, catalog = [], env = process.env } = {}) {
  if (normalizeFlowRuntime(runtime, 'claude') === 'codex') {
    const override = env.TP_FLOW_CODEX_CONDUCTOR_MODEL
    if (override === 'inherit') return undefined
    const visible = modelCatalogValues(catalog)
    if (override) return visible.has(override) ? override : undefined
    return originModel && visible.has(originModel) ? originModel : undefined
  }
  if (normalizeFlowRuntime(runtime, 'claude') === 'hermes') {
    const override = env.TP_FLOW_HERMES_CONDUCTOR_MODEL
    const visible = modelCatalogValues(catalog)
    if (override === 'inherit') return undefined
    if (override) return visible.has(override) ? override : undefined
    return originModel && visible.has(originModel) ? originModel : undefined
  }
  const override = env.TP_FLOW_CLAUDE_CONDUCTOR_MODEL || env.TP_FLOW_CONDUCTOR_MODEL
  if (override === 'inherit') return undefined
  // Claude non-regression: the conductor historically inherited the host default,
  // not the invoking lane's selected model.
  return override || undefined
}

export function spawnedLaneModelFor({ explicitModel, sliceType, runtime = 'claude', catalog = [], env = process.env } = {}) {
  return explicitModel || flowLaneModelFor({ sliceType, runtime, catalog, env })
}

export function resolveCodexModel(requested, catalog = []) {
  if (!requested) return undefined
  return modelCatalogValues(catalog).has(requested) ? requested : undefined
}

/**
 * Effective model for a codex lane open. `requested` is the explicit pick OR the
 * host config.toml default (readCodexDefaultModel). A requested model that is not
 * in the account catalog must NOT degrade to "omit -m": codex then falls back to
 * its own config.toml default, which — if that default is itself stale (e.g.
 * gpt-5.1-codex-max after OpenAI pulled it from ChatGPT-plan availability) — 400s
 * every model-less spawn before the first token ("The 'gpt-5.1-codex-max' model is
 * not supported when using Codex with a ChatGPT account"). Fall back to the
 * advertised balanced default instead; undefined only when the catalog is empty.
 */
export function codexSpawnModelFor(requested, catalog = []) {
  return resolveCodexModel(requested, catalog)
    || flowLaneModelFor({ sliceType: 'feature', runtime: 'codex', catalog })
}

export function assertRuntimeModelCompatible({ runtime = 'claude', provider = null, model } = {}) {
  if (runtime === 'claude' && (!provider || provider === 'anthropic') && /^gpt-/i.test(String(model || ''))) {
    throw new Error(`Codex model ${JSON.stringify(model)} cannot run on the built-in Claude provider`)
  }
  return true
}
