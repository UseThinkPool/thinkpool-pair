import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const REGISTRY_URL = new URL('./thinkpool-capabilities.json', import.meta.url)

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const child of Object.values(value)) deepFreeze(child)
  return value
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]))
}

export function computePromptBundleHash(registry) {
  return createHash('sha256').update(JSON.stringify(stableValue(registry))).digest('hex')
}

export function validatePromptRegistry(registry) {
  const errors = []
  if (!Number.isInteger(registry?.schemaVersion) || registry.schemaVersion < 1) errors.push('schemaVersion must be a positive integer')
  if (!Number.isInteger(registry?.bundleVersion) || registry.bundleVersion < 1) errors.push('bundleVersion must be a positive integer')
  if (!Array.isArray(registry?.contracts) || registry.contracts.length === 0) errors.push('contracts must be a non-empty array')
  const ids = new Set()
  const routeIds = new Set()
  for (const contract of registry?.contracts || []) {
    if (!contract?.id || !/^[a-z0-9-]+$/.test(contract.id)) errors.push(`invalid contract id: ${contract?.id || '<missing>'}`)
    else if (ids.has(contract.id)) errors.push(`duplicate contract id: ${contract.id}`)
    else ids.add(contract.id)
    if (!Number.isInteger(contract?.version) || contract.version < 1) errors.push(`${contract?.id || '<missing>'}: version must be a positive integer`)
    if (!Array.isArray(contract?.impact)) errors.push(`${contract?.id || '<missing>'}: impact must be an array`)
    if (!Array.isArray(contract?.evidence) || contract.evidence.length === 0) errors.push(`${contract?.id || '<missing>'}: evidence must be a non-empty array`)
    if (!(contract?.routes?.length || contract?.globalPrompt || contract?.expandedPrompt || contract?.interactionPrompt)) {
      errors.push(`${contract?.id || '<missing>'}: at least one compiled prompt surface is required`)
    }
    for (const impact of contract?.impact || []) {
      if (!impact?.path || typeof impact.path !== 'string') errors.push(`${contract.id}: every impact entry needs a path`)
      if (impact?.diffPattern) {
        try { new RegExp(impact.diffPattern, 'i') } catch { errors.push(`${contract.id}: invalid impact regex for ${impact.path}`) }
      }
    }
    for (const evidence of contract?.evidence || []) {
      if (!evidence?.path || !evidence?.pattern) errors.push(`${contract.id}: every evidence entry needs path and pattern`)
      else {
        try { new RegExp(evidence.pattern, 'm') } catch { errors.push(`${contract.id}: invalid evidence regex for ${evidence.path}`) }
      }
    }
    for (const route of contract?.routes || []) {
      if (!route?.id || routeIds.has(route.id)) errors.push(`duplicate or missing route id: ${route?.id || '<missing>'}`)
      else routeIds.add(route.id)
      if (!Array.isArray(route?.tools) || route.tools.length === 0) errors.push(`${contract.id}/${route?.id}: tools must be non-empty`)
      if (!route?.prompt || !route?.trigger) errors.push(`${contract.id}/${route?.id}: prompt and trigger are required`)
      if (route?.scope != null && route.scope !== 'triggered') errors.push(`${contract.id}/${route?.id}: scope must be "triggered" when set`)
      else {
        try { new RegExp(route.trigger, 'i') } catch { errors.push(`${contract.id}/${route.id}: trigger is not a valid regex`) }
      }
    }
  }
  return errors
}

const parsed = JSON.parse(readFileSync(REGISTRY_URL, 'utf8'))
const registryErrors = validatePromptRegistry(parsed)
if (registryErrors.length) throw new Error(`Invalid thinkpool prompt registry:\n- ${registryErrors.join('\n- ')}`)

export const THINKPOOL_PROMPT_REGISTRY = deepFreeze(parsed)
export const THINKPOOL_CAPABILITY_CONTRACTS = THINKPOOL_PROMPT_REGISTRY.contracts
export const THINKPOOL_CAPABILITY_ROUTES = deepFreeze(THINKPOOL_CAPABILITY_CONTRACTS.flatMap((contract) =>
  (contract.routes || []).map(({ prompt, ...route }) => ({ ...route, rule: prompt }))))

export function thinkPoolCapabilityContract(id) {
  const contract = THINKPOOL_CAPABILITY_CONTRACTS.find((entry) => entry.id === id)
  if (!contract) throw new Error(`Unknown thinkpool capability contract: ${id}`)
  return contract
}

export const THINKPOOL_PROMPT_BUNDLE = deepFreeze({
  schemaVersion: THINKPOOL_PROMPT_REGISTRY.schemaVersion,
  version: THINKPOOL_PROMPT_REGISTRY.bundleVersion,
  hash: computePromptBundleHash(THINKPOOL_PROMPT_REGISTRY),
  contracts: THINKPOOL_CAPABILITY_CONTRACTS.map(({ id, version }) => ({ id, version })),
})
