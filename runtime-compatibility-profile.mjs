// A profile is exact evidence, not a provider promise.  This module is kept
// dependency-free so picker/status projections can consume it safely.
const safe = (value, max = 160) => typeof value === 'string' && value.length > 0 && value.length <= max
const checks = (value) => Array.isArray(value) ? [...new Set(value.filter((item) => /^[a-z][a-z0-9_-]{1,80}$/.test(item)))] : []

export function createCompatibilityProfile({ runtime, runtimeVersion, modelId = null, role, platform, observedAt, checks: namedChecks = [], capabilities = {}, available = true } = {}) {
  const observedChecks = checks(namedChecks)
  const identity = safe(runtime) && safe(runtimeVersion) && safe(role) && safe(platform) && safe(observedAt, 32)
  // Availability and model catalog rows are not proof.  A verified profile
  // requires an exact runtime version and an executed ACP handshake check.
  const verified = available === true && identity && observedChecks.includes('acp_initialize') && observedChecks.includes('session_lifecycle')
  return Object.freeze({ version: 1, runtime: runtime || null, runtimeVersion: runtimeVersion || null, modelId: modelId || null, role: role || null, platform: platform || null, observedAt: observedAt || null, checks: Object.freeze(observedChecks), capabilities: Object.freeze({ ...capabilities }), available: available === true, verified })
}

export function projectCompatibilityProfile(profile) {
  const valid = profile && typeof profile === 'object' && profile.version === 1
  return Object.freeze({ runtime: valid ? profile.runtime : null, modelId: valid ? profile.modelId : null, verified: valid && profile.verified === true, available: valid && profile.available === true, capabilities: valid ? profile.capabilities : {}, observedAt: valid ? profile.observedAt : null })
}
