// Small public boundary for bridge-owned runtime adapters.  It intentionally
// describes a subprocess protocol, not an in-process extension API.
export const RUNTIME_ADAPTER_VERSION = 1

const LIFECYCLES = new Set(['start', 'new_session', 'resume', 'prompt', 'cancel', 'close', 'crash'])
const CAPABILITIES = new Set(['streaming', 'permission_request', 'cancellation', 'resume', 'new_session', 'model_catalog', 'mode_catalog', 'images'])

const plain = (value) => value && typeof value === 'object' && !Array.isArray(value)

export function adapterFailureReceipt({ runtime, check, code, detail = '' } = {}) {
  return Object.freeze({ version: RUNTIME_ADAPTER_VERSION, runtime: String(runtime || ''), check: String(check || ''), ok: false, code: String(code || 'failed'), detail: String(detail || '').slice(0, 500) })
}

export function validateRuntimeAdapter(adapter) {
  if (!plain(adapter) || adapter.version !== RUNTIME_ADAPTER_VERSION) return adapterFailureReceipt({ runtime: adapter?.runtime, check: 'adapter_schema', code: 'unsupported_adapter_version' })
  if (!/^[a-z][a-z0-9-]{1,63}$/.test(String(adapter.runtime || ''))) return adapterFailureReceipt({ runtime: adapter?.runtime, check: 'adapter_schema', code: 'invalid_runtime_id' })
  if (!plain(adapter.subprocess) || typeof adapter.subprocess.command !== 'string' || !Array.isArray(adapter.subprocess.args)) return adapterFailureReceipt({ runtime: adapter.runtime, check: 'subprocess_boundary', code: 'invalid_subprocess_boundary' })
  if (!Array.isArray(adapter.lifecycle) || adapter.lifecycle.some((item) => !LIFECYCLES.has(item))) return adapterFailureReceipt({ runtime: adapter.runtime, check: 'lifecycle', code: 'invalid_lifecycle' })
  if (!plain(adapter.capabilities) || Object.entries(adapter.capabilities).some(([name, value]) => !CAPABILITIES.has(name) || typeof value !== 'boolean')) return adapterFailureReceipt({ runtime: adapter.runtime, check: 'capabilities', code: 'invalid_capability_schema' })
  return Object.freeze({ version: RUNTIME_ADAPTER_VERSION, runtime: adapter.runtime, ok: true, checks: ['adapter_schema', 'subprocess_boundary', 'lifecycle', 'capabilities'] })
}

// A conformance result is evidence of named executed checks.  Catalog presence
// alone is deliberately not a check, so it can never manufacture “verified”.
export function runRuntimeAdapterConformance(adapter, observations = {}) {
  const schema = validateRuntimeAdapter(adapter)
  if (!schema.ok) return schema
  const namedChecks = Array.isArray(observations.checks) ? observations.checks.filter((item) => /^[a-z][a-z0-9_-]{1,80}$/.test(item)) : []
  const failures = Array.isArray(observations.failures) ? observations.failures.filter(Boolean).map(String).slice(0, 16) : []
  if (!namedChecks.length) return adapterFailureReceipt({ runtime: adapter.runtime, check: 'conformance', code: 'no_observed_checks' })
  if (failures.length) return adapterFailureReceipt({ runtime: adapter.runtime, check: 'conformance', code: 'observed_check_failed', detail: failures.join('; ') })
  return Object.freeze({ version: RUNTIME_ADAPTER_VERSION, runtime: adapter.runtime, ok: true, checks: [...new Set([...schema.checks, ...namedChecks])], observedAt: typeof observations.observedAt === 'string' ? observations.observedAt : null })
}
