// Realtime delivers code-abort and the browser's newly-flushed code-turn through
// independent handlers. Keep that next human turn behind the runtime's real abort
// completion so a late aborted boundary cannot close the new turn.

const MAX_ABORT_COMMANDS = 128

const positiveInt = (value) => {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0
}

const rememberAbortCommand = (entry, cid) => {
  if (!entry._abortCommandCids) entry._abortCommandCids = new Set()
  entry._abortCommandCids.add(cid)
  while (entry._abortCommandCids.size > MAX_ABORT_COMMANDS) {
    entry._abortCommandCids.delete(entry._abortCommandCids.values().next().value)
  }
}

// Stop is a causal command for ONE turn revision, never "abort whatever is
// current when this packet eventually arrives". The browser sends it over both
// the fast socket and acknowledged HTTP, whose delivery order is deliberately
// independent across reconnects. Duplicate cids collapse here; a stale command
// cannot cross a later rising edge.
//
// A person can press Stop before their just-sent code-turn reaches the bridge.
// In that one case targetTurnRev is exactly current+1 and targetTurnCid binds the
// deferred command to that future dispatch. Any other future revision is invalid.
export function admitAbortRequest(entry, payload = {}) {
  const cid = typeof payload.cid === 'string' ? payload.cid.trim() : ''
  const targetTurnRev = positiveInt(payload.turnRev)
  const targetTurnCid = typeof payload.turnCid === 'string' ? payload.turnCid.trim() : ''
  const currentTurnRev = positiveInt(entry?._turnRev)

  if (!entry?.session) return { action: 'reject', code: 'session_unavailable', currentTurnRev }
  if (!cid) return { action: 'reject', code: 'missing_abort_id', currentTurnRev }
  if (entry._abortCommandCids?.has(cid)) return { action: 'duplicate', code: 'duplicate', currentTurnRev }
  if (!targetTurnRev) return { action: 'reject', code: 'missing_turn_revision', currentTurnRev }
  if (targetTurnRev < currentTurnRev) return { action: 'reject', code: 'stale_turn', currentTurnRev }
  if (targetTurnRev > currentTurnRev + 1) return { action: 'reject', code: 'future_turn', currentTurnRev }

  if (targetTurnRev === currentTurnRev + 1) {
    if (entry._busyAnn === true) return { action: 'reject', code: 'future_turn', currentTurnRev }
    if (!targetTurnCid) return { action: 'reject', code: 'missing_turn_id', currentTurnRev }
    rememberAbortCommand(entry, cid)
    entry._pendingAbortRequest = { cid, turnRev: targetTurnRev, turnCid: targetTurnCid }
    return { action: 'defer', code: 'awaiting_turn', currentTurnRev, targetTurnRev }
  }

  if (entry._busyAnn !== true) return { action: 'reject', code: 'turn_already_settled', currentTurnRev }
  rememberAbortCommand(entry, cid)
  return { action: 'abort', code: 'accepted', currentTurnRev, targetTurnRev }
}

// Called immediately after a browser-authored turn claims its bridge revision.
// A different turn consuming the predicted revision supersedes the deferred Stop
// rather than letting it abort somebody else's work.
export function takePendingAbortRequest(entry, { turnRev, turnCid } = {}) {
  const pending = entry?._pendingAbortRequest
  if (!pending) return null
  const acceptedTurnRev = positiveInt(turnRev)
  if (acceptedTurnRev < pending.turnRev) return null
  entry._pendingAbortRequest = null
  if (acceptedTurnRev !== pending.turnRev || !turnCid || turnCid !== pending.turnCid) return null
  return pending
}

export function queueAbortBarrier(entry, runAbort = () => entry?.session?.abort?.()) {
  if (!entry) return Promise.resolve()
  const prior = entry._abortBarrier || Promise.resolve()
  let barrier
  barrier = Promise.resolve(prior)
    .catch(() => {})
    .then(() => runAbort())
    .catch(() => {})
    .finally(() => {
      if (entry._abortBarrier === barrier) entry._abortBarrier = null
    })
  entry._abortBarrier = barrier
  return barrier
}

export async function waitForAbortBarrier(entry) {
  const barrier = entry?._abortBarrier
  if (barrier) await barrier
}
