// Ordered, acknowledged delivery for bridge-produced transcript events.
//
// The bridge's local JSONL archive is durable, but a live `code-event` still
// has to cross Realtime before either viewer can write its shared tx: snapshot.
// Never let a failed (or merely late) durable assistant frame allow its terminal
// result to overtake it. Volatile cumulative snapshots are different: only the
// newest queued value matters, and a failed snapshot must not retry-block the
// durable final. A fresh browser replay remains the crash-recovery backstop.

const defaultWait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const frameBytes = (frame) => {
  try { return Buffer.byteLength(JSON.stringify(frame)) } catch { return Infinity }
}

export const acceptedRealtimeDelivery = (result) =>
  result === 'ok' || result?.success === true

export function createEventDeliveryQueue ({
  send,
  wait = defaultWait,
  retryDelay = (attempt) => Math.min(10_000, 250 * (2 ** Math.min(attempt, 6))),
  maxFrames = 4096,
  maxBytes = 8 * 1024 * 1024,
  sizeOf = frameBytes,
  onDrained = null,
} = {}) {
  if (typeof send !== 'function') throw new TypeError('event delivery queue requires send(frame)')
  const frames = []
  let queuedBytes = 0
  let running = false
  let closed = false
  let idle = Promise.resolve()
  let settleIdle = null

  const removeAt = (index) => {
    const [removed] = frames.splice(index, 1)
    if (removed) queuedBytes -= removed.bytes
    return removed
  }
  // Durable frames are causality barriers. A volatile snapshot can replace a
  // matching snapshot after the last barrier, even if other lanes interleave.
  const latestReplaceable = (key) => {
    for (let i = frames.length - 1; i >= (running ? 1 : 0); i--) {
      if (frames[i].barrier) break
      if (frames[i].coalesceKey === key) return i
    }
    return -1
  }
  const run = async () => {
    if (running || closed) return
    running = true
    try {
      while (!closed && frames.length) {
        const head = frames[0]
        let result = null
        try { result = await send(head.frame) } catch { result = null }
        if (acceptedRealtimeDelivery(result) || head.retry === false) {
          removeAt(0)
          continue
        }
        head.attempt += 1
        await wait(retryDelay(head.attempt))
      }
    } finally {
      running = false
      if (!frames.length) {
        if (settleIdle) { settleIdle(); settleIdle = null }
        // A transport recovery must be observable by the owner without keeping
        // a promise chain for every refused durable frame.
        try { onDrained?.() } catch { /* recovery is best-effort */ }
      }
      if (!closed && frames.length) void run()
    }
  }

  return {
    enqueue (frame, { coalesceKey = null, retry = true } = {}) {
      if (closed) return { accepted: false, reason: 'closed' }
      let bytes = Infinity
      try { bytes = sizeOf(frame) } catch { bytes = Infinity }
      if (!Number.isFinite(bytes) || bytes > maxBytes) return { accepted: false, reason: 'frame_too_large' }
      if (!frames.length && !running) idle = new Promise((resolve) => { settleIdle = resolve })
      if (coalesceKey) {
        const index = latestReplaceable(coalesceKey)
        if (index >= 0) removeAt(index)
      }
      // Never evict durable transcript facts. A caller that gets backpressure
      // must retain/admit later rather than silently losing a final.
      while (frames.length >= maxFrames || queuedBytes + bytes > maxBytes) {
        const index = frames.findIndex((item, i) => i >= (running ? 1 : 0) && item.coalesceKey)
        if (index < 0) return { accepted: false, reason: 'backpressure', pending: frames.length, bytes: queuedBytes }
        removeAt(index)
      }
      frames.push({ frame, bytes, attempt: 0, coalesceKey, retry, barrier: !coalesceKey })
      queuedBytes += bytes
      void run()
      return { accepted: true, pending: frames.length, bytes: queuedBytes }
    },
    pending: () => frames.length,
    pendingBytes: () => queuedBytes,
    whenIdle: () => idle,
    close () {
      closed = true
      frames.length = 0
      queuedBytes = 0
      if (settleIdle) { settleIdle(); settleIdle = null }
    },
  }
}
