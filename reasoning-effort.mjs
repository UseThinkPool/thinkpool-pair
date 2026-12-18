// One reasoning-effort contract for the bridge and the Code-room picker.
//
// Codex publishes model-specific effort support in models_cache.json. Keep that
// provider metadata authoritative instead of freezing another UI/bridge enum.
// Ultra is a native Codex setting; thinkpool Cascade remains independent prompt
// intent and is never inferred from the selected reasoning effort.

export const STANDARD_REASONING_EFFORT_IDS = Object.freeze([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
])

export const HERMES_REASONING_EFFORT_IDS = Object.freeze([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
])

export const REASONING_EFFORT_META = Object.freeze([
  Object.freeze({ id: 'low', label: 'Max speed', short: 'Speed', hint: 'lightest reasoning' }),
  Object.freeze({ id: 'medium', label: 'Balanced', short: 'Balanced', hint: 'speed + depth' }),
  Object.freeze({ id: 'high', label: 'Think hard', short: 'High', hint: 'deeper reasoning' }),
  Object.freeze({ id: 'xhigh', label: 'Think harder', short: 'XHigh', hint: 'long-horizon work' }),
  Object.freeze({ id: 'max', label: 'Max thinking', short: 'Max', hint: 'deepest reasoning' }),
  Object.freeze({ id: 'ultra', label: 'Ultra', short: 'Ultra', hint: 'max + native delegation' }),
])

export const HERMES_REASONING_EFFORT_META = Object.freeze([
  Object.freeze({ id: 'none', label: 'Off', short: 'Off', hint: 'no model reasoning' }),
  Object.freeze({ id: 'minimal', label: 'Minimal', short: 'Minimal', hint: 'nearly instant' }),
  Object.freeze({ id: 'low', label: 'Max speed', short: 'Speed', hint: 'light reasoning' }),
  Object.freeze({ id: 'medium', label: 'Balanced', short: 'Balanced', hint: 'speed + depth' }),
  Object.freeze({ id: 'high', label: 'Think hard', short: 'High', hint: 'deeper reasoning' }),
  Object.freeze({ id: 'xhigh', label: 'Think harder', short: 'XHigh', hint: 'long-horizon work' }),
  Object.freeze({ id: 'max', label: 'Max thinking', short: 'Max', hint: 'provider maximum' }),
  Object.freeze({ id: 'ultra', label: 'Ultra', short: 'Ultra', hint: 'model’s top setting' }),
])

const EFFORT_TOKEN = /^[a-z][a-z0-9_-]{0,31}$/
const META_BY_ID = new Map(REASONING_EFFORT_META.map((item) => [item.id, item]))
const HERMES_META_BY_ID = new Map(HERMES_REASONING_EFFORT_META.map((item) => [item.id, item]))

const effortId = (value) => {
  const raw = typeof value === 'string'
    ? value
    : value?.effort ?? value?.id ?? value?.value
  const id = String(raw || '').trim().toLowerCase()
  return EFFORT_TOKEN.test(id) ? id : null
}

export function normalizeReasoningEffortList(values) {
  const seen = new Set()
  const result = []
  for (const value of (Array.isArray(values) ? values : [])) {
    const id = effortId(value)
    if (!id || id === 'none' || seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  return result
}

export function reasoningEffortMeta(id, runtime = '') {
  const safe = effortId(id) || 'high'
  const known = (runtime === 'hermes' ? HERMES_META_BY_ID : META_BY_ID).get(safe)
  if (known) return known
  const label = safe
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(' ')
  return Object.freeze({
    id: safe,
    label: label || safe,
    short: label || safe,
    hint: 'model-supported reasoning',
  })
}

const modelId = (model) => String(model?.value ?? model?.id ?? model?.slug ?? model?.model ?? '')

export function codexModelReasoningEfforts(models, selectedModel) {
  const selected = String(selectedModel || '')
  const model = (Array.isArray(models) ? models : []).find((item) => modelId(item) === selected)
  const reported = normalizeReasoningEffortList(
    model?.reasoningEfforts
      ?? model?.supportedReasoningLevels
      ?? model?.supported_reasoning_levels,
  )
  return reported.length ? reported : [...STANDARD_REASONING_EFFORT_IDS]
}

export function codexReasoningEfforts({
  models = [],
  model = null,
} = {}) {
  return codexModelReasoningEfforts(models, model)
}

export function reasoningEffortsForLane(runtime, lane = {}) {
  if (runtime === 'hermes') return [...HERMES_REASONING_EFFORT_IDS]
  // Claude: the SDK's own per-model catalog (supportedModels().supportedEffortLevels),
  // resolved by the live session for the lane's current model. Opus 4.6 / Sonnet 4.6 lack
  // xhigh and Haiku 4.5 takes no effort at all; unknown (catalog not loaded) keeps the
  // standard set rather than hiding the control.
  if (runtime === 'claude') {
    const levels = lane.session?.effortLevels
    if (Array.isArray(levels)) return levels.filter((id) => STANDARD_REASONING_EFFORT_IDS.includes(id))
    return [...STANDARD_REASONING_EFFORT_IDS]
  }
  if (runtime !== 'codex') return [...STANDARD_REASONING_EFFORT_IDS]
  return codexReasoningEfforts({
    models: lane.models,
    model: lane.model,
  })
}

export function normalizeCodexReasoningEffort(effort, options = {}) {
  const available = codexReasoningEfforts(options)
  const requested = effortId(effort)
  if (requested && available.includes(requested)) return requested
  // A persisted Ultra lane opened on a model/role that no longer supports
  // delegation should retain maximum single-agent depth, not fall to High.
  if (requested === 'ultra' && available.includes('max')) return 'max'
  if (available.includes('high')) return 'high'
  return available[0] || 'high'
}

export function normalizeStructuredEffort(runtime, effort, lane = {}) {
  if (effort === null) return null
  if (runtime === 'hermes') {
    const requested = effortId(effort)
    return requested && HERMES_REASONING_EFFORT_IDS.includes(requested) ? requested : 'high'
  }
  if (runtime === 'codex') {
    return normalizeCodexReasoningEffort(effort, {
      models: lane.models,
      model: lane.model,
    })
  }
  const requested = effortId(effort)
  return requested && STANDARD_REASONING_EFFORT_IDS.includes(requested) ? requested : 'high'
}

export function codexNativeReasoningEffort(effort) {
  const requested = effortId(effort)
  return requested || null
}
