import { pairKeyFor, pairTopic } from './cross-terminal.mjs'

// A standalone room bridge is already the authoritative process for its room. It
// must be reachable over the pair bus even when the account-level supervisor is
// not running. Keep the identity and request handling in a small tested module so
// the standalone path preserves the same pair-only and bounded-post invariants as
// account.mjs.

export function standalonePairIdentity ({ row, myUid } = {}) {
  const participants = Array.isArray(row?.participants) ? row.participants.map(String) : []
  const me = String(myUid || '')
  if (!me || String(row?.owner_id || '') !== me || participants.length !== 2 || !participants.includes(me)) return null
  const partnerUid = participants.find((uid) => uid !== me)
  const key = pairKeyFor(me, partnerUid)
  if (!partnerUid || !key) return null
  return { partnerUid, key, topic: pairTopic(key) }
}

export function createStandalonePairResponder ({
  room,
  roomName = null,
  host = null,
  formatPeek,
  receivePost,
  now = () => Date.now(),
  postLimit = 6,
  postWindowMs = 60_000,
} = {}) {
  if (!room || typeof formatPeek !== 'function' || typeof receivePost !== 'function') {
    throw new TypeError('room, formatPeek, and receivePost are required')
  }
  let bucket = { count: 0, resetAt: 0 }

  const isTarget = (payload) => String(payload?.targetRoom || '').toUpperCase().trim() === room
  const allowPost = () => {
    const t = now()
    if (t >= bucket.resetAt) bucket = { count: 0, resetAt: t + postWindowMs }
    if (bucket.count >= postLimit) return false
    bucket.count += 1
    return true
  }

  return Object.freeze({
    list: (payload) => ({ nonce: payload?.nonce, rooms: [{ code: room, name: roomName, host }] }),
    peek: (payload) => {
      if (!isTarget(payload)) return null
      try { return { nonce: payload?.nonce, text: formatPeek(payload) } }
      catch { return { nonce: payload?.nonce, error: 'Could not read that session.' } }
    },
    post: async (payload) => {
      if (!isTarget(payload)) return null
      if (!allowPost()) return { nonce: payload?.nonce, error: 'Too many cross-room posts to this device right now — try again shortly.' }
      try { return { nonce: payload?.nonce, ...(await receivePost(payload)) } }
      catch { return { nonce: payload?.nonce, error: `Could not deliver to room ${room}.` } }
    },
  })
}
