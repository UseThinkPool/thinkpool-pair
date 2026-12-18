const TOOL = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9_.:/-]{0,119}$/
const ROOM = /^[A-Z0-9-]{3,12}$/
const ELIGIBLE_RISKS = new Set(['medium', 'network'])

export function codePermissionRuleSignature(toolName, risk) {
  const tool = typeof toolName === 'string' ? toolName.trim() : ''
  return TOOL.test(tool) && ELIGIBLE_RISKS.has(risk) ? `${tool}:${risk}` : null
}

// A durable "always allow" rule authorizes future tool calls on the owner's machine,
// so only a rule the room OWNER created counts. Rules a partner created while Full
// control existed (retired 20261216030000) stay in the table but never auto-allow.
export function activePermissionRuleAllows(rules, { toolName, risk, ownerId } = {}) {
  const signature = codePermissionRuleSignature(toolName, risk)
  if (!signature || !ownerId || !Array.isArray(rules)) return false
  return rules.some((rule) => !rule?.revoked_at && rule?.created_by === ownerId &&
    codePermissionRuleSignature(rule?.tool_name, rule?.risk) === signature)
}

export async function fetchCodePermissionRules({
  supabaseUrl,
  anonKey,
  token,
  roomCode,
  fetcher = globalThis.fetch,
  timeoutMs = 1200,
} = {}) {
  const code = typeof roomCode === 'string' ? roomCode.toUpperCase().trim() : ''
  if (typeof fetcher !== 'function' || typeof supabaseUrl !== 'string' || !supabaseUrl ||
      typeof anonKey !== 'string' || !anonKey || typeof token !== 'string' || !token ||
      !ROOM.test(code)) {
    return Object.freeze({ ok: false, code: 'permission_rules_unavailable', rules: Object.freeze([]) })
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  timeout.unref?.()
  try {
    const response = await fetcher(`${supabaseUrl.replace(/\/$/, '')}/rest/v1/rpc/list_code_permission_rules`, {
      method: 'POST',
      headers: {
        apikey: anonKey,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ p_session_code: code, p_include_revoked: false }),
      signal: controller.signal,
    })
    if (!response?.ok) return Object.freeze({ ok: false, code: 'permission_rules_unavailable', rules: Object.freeze([]) })
    const data = await response.json()
    if (!Array.isArray(data)) return Object.freeze({ ok: false, code: 'permission_rules_invalid', rules: Object.freeze([]) })
    const rules = data.filter((rule) => !rule?.revoked_at && codePermissionRuleSignature(rule?.tool_name, rule?.risk))
    return Object.freeze({ ok: true, code: 'permission_rules_loaded', rules: Object.freeze(rules) })
  } catch {
    return Object.freeze({ ok: false, code: 'permission_rules_unavailable', rules: Object.freeze([]) })
  } finally {
    clearTimeout(timeout)
  }
}

export async function allowsCodePermissionRule(options = {}) {
  const signature = codePermissionRuleSignature(options.toolName, options.risk)
  if (!signature) return false
  const result = await fetchCodePermissionRules(options)
  return result.ok && activePermissionRuleAllows(result.rules, options)
}
