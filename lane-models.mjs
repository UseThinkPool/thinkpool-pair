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
  // Codex renames its models every few months (gpt-5.6-terra, gpt-6.1-terra), so
  // after the known names take the newest advertised member of the same family.
  if (candidates === CODEX_SCAFFOLD) return newestOfFamily(visible, /luna|mini|spark/i)
  if (candidates === CODEX_BALANCED) return newestOfFamily(visible, /terra/i)
  return undefined
}

const modelVersion = (model) => (String(model).match(/(\d+)(?:\.(\d+))?/) || []).slice(1, 3).map((part) => Number(part) || 0)

function newestOfFamily(visible, family) {
  return [...visible].filter((model) => family.test(model)).sort((a, b) => {
    const [aMajor = 0, aMinor = 0] = modelVersion(a)
    const [bMajor = 0, bMinor = 0] = modelVersion(b)
    return bMajor - aMajor || bMinor - aMinor
  })[0]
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
 * its own config.toml default, which 400s every turn when the account's plan does
 * not include it ("The 'gpt-5.6-sol' model is not supported when using Codex with
 * a ChatGPT account"). Use the default Codex reports for this account, then the
 * balanced tier, then anything advertised. Undefined only for an empty catalog.
 */
export function codexSpawnModelFor(requested, catalog = []) {
  const known = resolveCodexModel(requested, catalog) || resolveCodexModel(process.env.TP_FLOW_CODEX_LANE_MODEL, catalog)
  if (known) return known
  const accountDefault = (Array.isArray(catalog) ? catalog : []).find((model) => model?.isDefault === true)
  return resolveCodexModel(accountDefault?.value || accountDefault?.slug, catalog)
    || firstVisible(CODEX_BALANCED, catalog)
    || [...modelCatalogValues(catalog)][0]
}

export function assertRuntimeModelCompatible({ runtime = 'claude', provider = null, model } = {}) {
  if (runtime === 'claude' && (!provider || provider === 'anthropic') && /^gpt-/i.test(String(model || ''))) {
    throw new Error(`Codex model ${JSON.stringify(model)} cannot run on the built-in Claude provider`)
  }
  return true
}
