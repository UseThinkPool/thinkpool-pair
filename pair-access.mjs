// The pair-access contract is intentionally payload-free. Realtime authenticates
// the sender at the topic boundary, and the bridge never trusts an author id a
// browser supplied in a control frame.

export const PARTNER_ACCESS = Object.freeze({
  REVIEW: 'review',
  CONTROL: 'control',
})

export const PAIR_EVENT_CLASS = Object.freeze({
  HOST_CONTROL: 'host_control',
  STOP: 'stop',
  COLLABORATION: 'collaboration',
})

const HOST_CONTROL_EVENTS = new Set([
  'apply-update', 'bridge-update', 'providers-list-req',
  'voice-brief-cleanup', 'voice-brief-sync', 'provider-switch',
  'partner-access-changed',
  'pty-in', 'resize', 'session-deleted', 'term-open', 'term-close',
  'file-put', 'code-open', 'side-handback-request', 'code-turn', 'code-recap',
  'code-mode', 'code-effort', 'code-close', 'term-rename',
  'design-apply', 'design-restore',
])

// Full control is retired (20261216030000): a partner prompting agents on the
// owner's subscription is account sharing under Anthropic, OpenAI and Nous consumer
// terms. The database refuses 'control'; the bridge independently treats every
// stored value as Review, so a later migration or a stale row can never hand a
// partner host control or the ability to start agent work. PARTNER_ACCESS.CONTROL
// stays defined only so old rows and frames parse.
export function normalizePartnerAccess (_value) {
  return PARTNER_ACCESS.REVIEW
}

export function controlTopicForAccess (partnerAccess, roomCode) {
  const room = String(roomCode || '').toUpperCase()
  return `${normalizePartnerAccess(partnerAccess) === PARTNER_ACCESS.CONTROL ? 'tpcontrol' : 'tpowner-control'}:${room}`
}

export function classifyPairEvent (event) {
  if (event === 'code-abort') return PAIR_EVENT_CLASS.STOP
  if (HOST_CONTROL_EVENTS.has(event)) return PAIR_EVENT_CLASS.HOST_CONTROL
  return PAIR_EVENT_CLASS.COLLABORATION
}

// `owner` transport is already authenticated at Realtime RLS by owner_id. The
// bridge invokes this only for handlers in HOST_CONTROL_EVENTS, never based on
// a browser-provided role or author field.
export function bridgeHostControlTransportAllowed ({ transport } = {}) {
  return transport === 'owner'
}

export function canResolveHostAction ({ isOwner, actionKind } = {}) {
  if (actionKind === 'none') return true
  return isOwner === true
}

export function canCreateDurableAllowRule ({ isOwner } = {}) {
  return isOwner === true
}
