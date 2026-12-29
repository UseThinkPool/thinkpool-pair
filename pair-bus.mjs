// Deterministic request broker for the cross-machine pair bus.
//
// Supabase channel.send() is asynchronous and a channel is not usable until its
// subscription callback reports SUBSCRIBED. Keeping those facts in one tested
// primitive prevents a joining/dead channel from impersonating a reachable peer
// and prevents a fast reply from arriving before its waiter exists.

export const PAIR_BUS_STATUS = Object.freeze({
  JOINING: 'joining',
  SUBSCRIBED: 'subscribed',
  ERROR: 'error',
  CLOSED: 'closed',
})

export const pairBusStatusFromRealtime = (status) => {
  if (status === 'SUBSCRIBED') return PAIR_BUS_STATUS.SUBSCRIBED
  if (status === 'CLOSED') return PAIR_BUS_STATUS.CLOSED
  if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') return PAIR_BUS_STATUS.ERROR
  return PAIR_BUS_STATUS.JOINING
}

// Send on ONE partner's channel. An account has a channel per partner, and what one
// partner is sent (a message, or which room is being read) is not for the others.
export async function sendPairBroadcast (channels, partnerUid, event, payload) {
  const entry = partnerUid ? channels?.get?.(partnerUid) : null
  if (entry?.status !== PAIR_BUS_STATUS.SUBSCRIBED || !entry.channel?.send) return false
  try { return (await entry.channel.send({ type: 'broadcast', event, payload })) === 'ok' }
  catch { return false }
}

// A pair can have several bridges on its channel (a second computer). One that does not
// serve the room says so at once, while the one that does may be waiting for a person.
const NOT_SERVED_RE = /is not a room this device shares with you/

export function createPairBusBroker ({ channels, randomId, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  if (!channels?.get || typeof randomId !== 'function') throw new TypeError('channels and randomId are required')
  const waiters = new Map()

  const resolve = (partnerUid, payload) => {
    if (!payload?.nonce) return false
    const waiter = waiters.get(payload.nonce)
    if (!waiter || waiter.partnerUid !== partnerUid) return false
    if (waiter.mode === 'collect') { waiter.acc.push(payload); return true }
    // Keep waiting for the right one; report this only if nobody else answers in time.
    if (NOT_SERVED_RE.test(payload.error || '')) { waiter.notServed = payload; return true }
    clearTimer(waiter.timer); waiters.delete(payload.nonce); waiter.finish(payload)
    return true
  }

  const requestFirst = (partnerUid, event, payload = {}, timeoutMs) => new Promise((finish) => {
    const nonce = randomId()
    const timer = setTimer(() => { const last = waiters.get(nonce)?.notServed; waiters.delete(nonce); finish(last || null) }, timeoutMs)
    timer?.unref?.()
    waiters.set(nonce, { mode: 'first', partnerUid, finish, timer })
    void sendPairBroadcast(channels, partnerUid, event, { ...payload, nonce }).then((sent) => {
      if (sent || !waiters.has(nonce)) return
      clearTimer(timer); waiters.delete(nonce); finish(null)
    })
  })

  const requestCollect = (partnerUid, event, payload = {}, windowMs) => new Promise((finish) => {
    const nonce = randomId()
    const acc = []
    const timer = setTimer(() => { waiters.delete(nonce); finish(acc) }, windowMs)
    timer?.unref?.()
    waiters.set(nonce, { mode: 'collect', partnerUid, acc, finish, timer })
    void sendPairBroadcast(channels, partnerUid, event, { ...payload, nonce }).then((sent) => {
      if (sent || !waiters.has(nonce)) return
      clearTimer(timer); waiters.delete(nonce); finish(acc)
    })
  })

  const close = () => {
    for (const [nonce, waiter] of waiters) {
      clearTimer(waiter.timer)
      waiter.finish(waiter.mode === 'collect' ? waiter.acc : null)
      waiters.delete(nonce)
    }
  }

  return Object.freeze({ resolve, requestFirst, requestCollect, close, pendingCount: () => waiters.size })
}

// The database is the authorization/discovery source; bus replies are the live
// reachability source. Paired rooms remain visible while their host bridge is
// offline and become online only when that host actually answers on the bus.
export function mergePairRoomRoster ({ authorized = [], replies = [], myUid, localCodes = [] } = {}) {
  const local = new Set(localCodes)
  const rooms = new Map()
  for (const row of authorized) {
    if (!row?.code || row.owner_id === myUid || local.has(row.code)) continue
    rooms.set(row.code, { code: row.code, name: row.name || null, online: false })
  }
  for (const reply of replies) {
    for (const row of Array.isArray(reply?.rooms) ? reply.rooms : []) {
      if (!row?.code || local.has(row.code)) continue
      rooms.set(row.code, { code: row.code, name: row.name || rooms.get(row.code)?.name || null, host: row.host || null, online: true })
    }
  }
  return [...rooms.values()]
}

// May this message reach another room on the SAME computer? The owner's own messages reach
// all of the owner's rooms. In a shared room, anything else reaches only rooms shared with
// the same partner. `author` is 'owner' only when the saved message proves it, 'other' for
// a message someone else sent, and 'none' for turns no person wrote (a worker, a restart).
export function reachesLocalRoom ({ author, partnerUid, targetPartnerUid } = {}) {
  if (author === 'owner' || (author === 'none' && !partnerUid)) return true
  return !!partnerUid && partnerUid === targetPartnerUid
}
export const SHARED_ROOMS_ONLY_NOTE = 'Only rooms shared with the same partner can be reached from this message, because it was not confirmed as written by the room owner. The owner can ask for their other rooms.'
