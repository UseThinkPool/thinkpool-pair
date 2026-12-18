const clipped = (value, max = 160) => typeof value === 'string'
  ? value.replace(/\0/g, '').trim().slice(0, max)
  : ''

export function authorizeTerminalClose ({ entry, payload, now = Date.now() } = {}) {
  if (!entry) return { ok: false, reason: 'missing-session' }
  if (!entry.closeToken) return { ok: false, reason: 'missing-capability' }
  if (!payload?.closeToken || payload.closeToken !== entry.closeToken) {
    return { ok: false, reason: 'invalid-capability' }
  }
  const requestId = clipped(payload.requestId, 100)
  if (!requestId) return { ok: false, reason: 'missing-request-id' }
  return {
    ok: true,
    receipt: {
      version: 1,
      source: 'room-ui',
      requestId,
      requestedBy: clipped(payload.by, 120) || null,
      reason: clipped(payload.reason, 80) || 'remove-terminal',
      acceptedAt: Number(now) || Date.now(),
    },
  }
}

export function internalTerminalCloseReceipt ({ source, reason, requestedBy, requestId, parentId, now = Date.now() } = {}) {
  return {
    version: 1,
    source: clipped(source, 80) || 'bridge-internal',
    requestId: clipped(requestId, 100) || null,
    requestedBy: clipped(requestedBy, 120) || null,
    reason: clipped(reason, 80) || 'internal-close',
    parentId: clipped(parentId, 100) || null,
    acceptedAt: Number(now) || Date.now(),
  }
}
