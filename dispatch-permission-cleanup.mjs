// Durable cleanup for approvals that no longer have a live bridge promise behind
// them. A row is human-resolvable only while its originating local intent is live.
// When that intent is replaced, aborted, or restarted, cancel the exact pending
// row through the normal authenticated RPC rather than leaving a non-executable
// card/lifecycle blocker.

const PENDING = new Set(['pending'])
const SETTLED = new Set(['denied', 'idempotent_replay', 'already_resolved', 'stale_or_already_resolved', 'item_expired'])

const safeString = (value) => typeof value === 'string' && value.length > 0

export function pendingDurablePermissionItems (items, { bridgeId = null, currentBridgeId = null, terminalId = null, permissionIds = null, actionKinds = ['approval', 'dispatch'] } = {}) {
  if ((bridgeId != null && !safeString(bridgeId)) || (currentBridgeId != null && !safeString(currentBridgeId)) ||
      (terminalId != null && !safeString(terminalId)) || (terminalId == null && currentBridgeId == null)) return []
  const requested = permissionIds == null ? null : new Set(permissionIds.filter(safeString))
  const actions = new Set(actionKinds)
  return (Array.isArray(items) ? items : []).filter((item) => {
    const permissionId = item?.request_context?.permission_id
    return PENDING.has(item?.status) && item?.item_kind === 'approval' && actions.has(item?.action_kind) &&
      (!bridgeId || item?.bridge_authority_id === bridgeId) &&
      (!currentBridgeId || item?.bridge_authority_id !== currentBridgeId) &&
      (!terminalId || item?.local_authority_id === terminalId) &&
      safeString(permissionId) && (!requested || requested.has(permissionId))
  })
}

export function pendingDispatchItems (items, options = {}) {
  return pendingDurablePermissionItems(items, { ...options, actionKinds: ['dispatch'] })
}

const rpc = async ({ fetchImpl, supabaseUrl, headers, name, body }) => {
  const response = await fetchImpl(`${String(supabaseUrl).replace(/\/$/, '')}/rest/v1/rpc/${name}`, {
    method: 'POST', headers, body: JSON.stringify(body),
  })
  if (!response?.ok) throw new Error(`${name}_failed`)
  return response.json()
}

// Fetch through list_code_pair_controls so RLS applies to the bridge's current
// room-member identity.  Never accept an id supplied by a public broadcast.
export async function cancelDurablePermissions ({
  fetchImpl = globalThis.fetch, supabaseUrl, anonKey, token, roomCode, bridgeId,
  currentBridgeId = null, terminalId = null, permissionIds = null,
  reason = 'permission_aborted', actionKinds = ['approval', 'dispatch'],
} = {}) {
  if (typeof fetchImpl !== 'function' || !safeString(supabaseUrl) || !safeString(anonKey) ||
      !safeString(token) || !safeString(roomCode) || (bridgeId != null && !safeString(bridgeId)) ||
      (currentBridgeId != null && !safeString(currentBridgeId)) ||
      (terminalId != null && !safeString(terminalId)) || (terminalId == null && currentBridgeId == null)) {
    return Object.freeze({ ok: false, code: 'cleanup_unavailable', canceled: 0 })
  }
  if (permissionIds != null && (!Array.isArray(permissionIds) || !permissionIds.length)) {
    return Object.freeze({ ok: true, code: 'nothing_to_cancel', canceled: 0 })
  }
  const headers = { apikey: anonKey, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  try {
    const listed = await rpc({ fetchImpl, supabaseUrl, headers, name: 'list_code_pair_controls', body: {
      p_session_code: String(roomCode).toUpperCase(), p_status: null, p_limit: 100,
    } })
    const candidates = pendingDurablePermissionItems(listed, { bridgeId, currentBridgeId, terminalId, permissionIds, actionKinds })
    const outcomes = await Promise.all(candidates.map(async (item) => {
      const result = await rpc({ fetchImpl, supabaseUrl, headers, name: 'resolve_code_pair_control', body: {
        p_item_id: item.id,
        p_expected_version: item.version,
        p_decision: 'deny',
        p_resolution_code: 'canceled',
        p_resolution_payload: { decision: 'deny', reason },
        // A restart receives a fresh bridge ID. The old row remains protected
        // by its immutable authority binding, so resolve it with that exact
        // value after the owner-authenticated RLS list—not a guessed current ID.
        p_bridge_authority_id: item.bridge_authority_id,
        p_local_authority_id: item.local_authority_id,
        p_idempotency_key: `cancel-permission:${item.id}:${reason}`.slice(0, 160),
      } })
      return { id: item.id, code: result?.code || 'invalid_response', ok: Boolean(result?.ok) && SETTLED.has(result.code) }
    }))
    const canceled = outcomes.filter((outcome) => outcome.ok).length
    return Object.freeze({ ok: canceled === outcomes.length, code: canceled === outcomes.length ? 'canceled' : 'cleanup_partial', canceled, outcomes: Object.freeze(outcomes) })
  } catch {
    return Object.freeze({ ok: false, code: 'cleanup_failed', canceled: 0 })
  }
}

export function cancelDurableDispatchPermissions (options = {}) {
  return cancelDurablePermissions({ ...options, actionKinds: ['dispatch'] })
}
