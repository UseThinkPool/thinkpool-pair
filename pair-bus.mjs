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

export const subscribedPairChannels = (channels) =>
  [...(channels?.values?.() || [])].filter((entry) =>
    entry?.status === PAIR_BUS_STATUS.SUBSCRIBED && entry?.channel?.send)

export async function sendPairBroadcast (channels, event, payload) {
  const results = await Promise.all(subscribedPairChannels(channels).map(async ({ channel }) => {
    try { return (await channel.send({ type: 'broadcast', event, payload })) === 'ok' }
    catch { return false }
  }))
  return results.filter(Boolean).length
}

export function createPairBusBroker ({ channels, randomId, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  if (!channels?.values || typeof randomId !== 'function') throw new TypeError('channels and randomId are required')
  const waiters = new Map()

  const resolve = (payload) => {
    if (!payload?.nonce) return false
    const waiter = waiters.get(payload.nonce)
    if (!waiter) return false
    if (waiter.mode === 'collect') { waiter.acc.push(payload); return true }
    clearTimer(waiter.timer); waiters.delete(payload.nonce); waiter.finish(payload)
    return true
  }

  const requestFirst = (event, payload = {}, timeoutMs) => new Promise((finish) => {
    const nonce = randomId()
    const timer = setTimer(() => { waiters.delete(nonce); finish(null) }, timeoutMs)
    timer?.unref?.()
    waiters.set(nonce, { mode: 'first', finish, timer })
    void sendPairBroadcast(channels, event, { ...payload, nonce }).then((sent) => {
      if (sent || !waiters.has(nonce)) return
      clearTimer(timer); waiters.delete(nonce); finish(null)
    })
  })

  const requestCollect = (event, payload = {}, windowMs) => new Promise((finish) => {
    const nonce = randomId()
    const acc = []
    const timer = setTimer(() => { waiters.delete(nonce); finish(acc) }, windowMs)
    timer?.unref?.()
    waiters.set(nonce, { mode: 'collect', acc, finish, timer })
    void sendPairBroadcast(channels, event, { ...payload, nonce }).then((sent) => {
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
