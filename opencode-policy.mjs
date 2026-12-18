const SECRET_ENV = /(?:TOKEN|SECRET|PASSWORD|PRIVATE_KEY|API_KEY|ACCESS_KEY|CREDENTIAL|AUTHORIZATION)/i
export const OPENCODE_SUPPORTED_SLICE_TYPES = Object.freeze(['scaffold', 'feature', 'fix'])

export const opencodeChildEnv = (env = {}) => Object.fromEntries(Object.entries(env).filter(([key]) => !SECRET_ENV.test(key)))

export function opencodeRoleAdmission({ flowRole = null, sliceType = null } = {}) {
  if (flowRole) return Object.freeze({ ok: false, code: 'flow_roles_unsupported' })
  if (sliceType === 'review' || sliceType === 'plan') return Object.freeze({ ok: false, code: 'structural_role_unsupported' })
  if (sliceType && !OPENCODE_SUPPORTED_SLICE_TYPES.includes(sliceType)) return Object.freeze({ ok: false, code: 'slice_type_unsupported' })
  return Object.freeze({ ok: true, role: sliceType || 'ordinary' })
}

export function opencodePermissionOutcome(decision, options = []) {
  if (decision !== 'allow') return { outcome: 'cancelled' }
  const allowed = options.find((item) => item?.kind === 'allow_once' && item?.optionId === 'allow_once')
  return allowed ? { outcome: 'selected', optionId: allowed.optionId } : { outcome: 'cancelled' }
}
