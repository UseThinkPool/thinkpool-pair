// Durable authority check for the bridge's public `code-perm` transport.
// Realtime is only a wake-up hint: the owner-authenticated REST reads below
// must reproduce the resolved item and its unique delivery-attempt record before
// a local pending action is allowed to move.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9._:@-]{7,159}$/
const FINAL_STATUS = new Set(['resolved', 'denied'])

const denied = (code) => Object.freeze({ ok: false, code })

// Only the room owner resolves a host-action card. The database enforces this with
// _deny_review_partner_host_resolution while the room is Review; the bridge checks it
// independently against the room's owner id so a widened policy or a revived
// 'control' row still cannot let a partner approve work on the owner's machine.
export function verifyPairControlDeliveryAuthority ({ item, attempts, payload, roomCode, bridgeId, ownerId } = {}) {
  if (!item || !payload || !UUID.test(String(payload.controlItemId || '')) ||
      !SAFE_KEY.test(String(payload.attemptKey || '')) ||
      !Number.isSafeInteger(payload.controlVersion) || payload.controlVersion < 1) {
    return denied('invalid_delivery_hint')
  }
  const context = item.request_context
  const resolution = item.resolution_payload
  if (item.id !== payload.controlItemId || item.session_code !== String(roomCode || '').toUpperCase() ||
      item.item_kind !== 'approval' || !['approval', 'dispatch'].includes(item.action_kind) ||
      item.resolution_policy !== 'either_member' || item.required_actor_id != null ||
      !FINAL_STATUS.has(item.status) || Number(item.version) !== payload.controlVersion ||
      item.bridge_authority_id !== bridgeId || item.local_authority_id !== payload.term ||
      !context || context.permission_id !== payload.id || context.terminal_ref !== payload.term ||
      !resolution || resolution.decision !== payload.decision || !item.resolved_by) {
    return denied('authority_mismatch')
  }
  if ((item.status === 'resolved' && !['approved', 'answered'].includes(item.resolution_code)) ||
      (item.status === 'denied' && item.resolution_code !== 'rejected')) {
    return denied('resolution_mismatch')
  }
  if (!ownerId || item.resolved_by !== ownerId) return denied('owner_required')
  const matching = Array.isArray(attempts) ? attempts.filter((event) =>
    event?.actor_id === item.resolved_by && Number(event.item_version) === Number(item.version) &&
    event.correlation_key === payload.attemptKey && event.payload?.data?.transport === 'code-perm') : []
  if (matching.length !== 1) return denied('delivery_attempt_unverified')
  const durableResponder = resolution.responder
  const responder = durableResponder && durableResponder.id === item.resolved_by
    ? {
        id: item.resolved_by,
        name: typeof durableResponder.name === 'string' && durableResponder.name.trim()
          ? durableResponder.name.trim().slice(0, 120)
          : null,
      }
    : { id: item.resolved_by, name: null }
  return Object.freeze({
    ok: true,
    code: 'durable_delivery_authorized',
    decision: resolution.decision,
    // App Server input is recovered from the durable resolution only. The public
    // broadcast intentionally remains a wake-up hint and cannot supply answers.
    answers: resolution.answers && typeof resolution.answers === 'object' ? resolution.answers : {},
    responder: Object.freeze(responder),
    itemId: item.id,
    version: Number(item.version),
    attemptKey: payload.attemptKey,
  })
}

export async function fetchPairControlDeliveryAuthority ({
  fetchImpl = globalThis.fetch, supabaseUrl, anonKey, token, roomCode, bridgeId, payload, ownerId,
} = {}) {
  if (typeof fetchImpl !== 'function' || !supabaseUrl || !anonKey || !token || !roomCode || !bridgeId || !ownerId ||
      !UUID.test(String(payload?.controlItemId || '')) || !SAFE_KEY.test(String(payload?.attemptKey || ''))) {
    return denied('authority_unavailable')
  }
  const headers = { apikey: anonKey, Authorization: `Bearer ${token}` }
  const itemUrl = new URL('/rest/v1/code_pair_control_items', supabaseUrl)
  itemUrl.searchParams.set('id', `eq.${payload.controlItemId}`)
  itemUrl.searchParams.set('session_code', `eq.${String(roomCode).toUpperCase()}`)
  itemUrl.searchParams.set('select', 'id,session_code,item_kind,action_kind,resolution_policy,required_actor_id,status,version,resolution_code,resolution_payload,resolved_by,bridge_authority_id,local_authority_id,request_context')
  const eventUrl = new URL('/rest/v1/code_pair_control_events', supabaseUrl)
  eventUrl.searchParams.set('item_id', `eq.${payload.controlItemId}`)
  eventUrl.searchParams.set('event_type', 'eq.delivery_attempted')
  eventUrl.searchParams.set('correlation_key', `eq.${payload.attemptKey}`)
  eventUrl.searchParams.set('select', 'actor_id,item_version,correlation_key,payload')
  eventUrl.searchParams.set('limit', '2')
  try {
    const [itemResponse, eventResponse] = await Promise.all([
      fetchImpl(itemUrl, { headers }), fetchImpl(eventUrl, { headers }),
    ])
    if (!itemResponse.ok || !eventResponse.ok) return denied('authority_read_failed')
    const [items, attempts] = await Promise.all([itemResponse.json(), eventResponse.json()])
    if (!Array.isArray(items) || items.length !== 1 || !Array.isArray(attempts)) return denied('authority_read_invalid')
    return verifyPairControlDeliveryAuthority({ item: items[0], attempts, payload, roomCode, bridgeId, ownerId })
  } catch {
    return denied('authority_read_failed')
  }
}
