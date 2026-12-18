// Cumulative provider snapshots are replace-in-place UI state, not transcript
// facts. Deliver the first immediately and coalesce a burst to its latest frame;
// any durable event flushes the pending snapshot first to preserve wire order.
//
// 75ms is a readable 13.3fps ceiling: quick enough for an active reply without
// turning every provider delta into a realtime broadcast or a full UI repaint.
export const CUMULATIVE_EVENT_RELAY_WAIT_MS = 75

export function createCumulativeEventRelay(emit, waitMs = CUMULATIVE_EVENT_RELAY_WAIT_MS) {
  let lastSentAt = 0
  let pending = null
  let timer = null

  const send = (event) => {
    lastSentAt = Date.now()
    emit(event)
  }
  const flush = () => {
    if (timer) clearTimeout(timer)
    timer = null
    if (!pending) return
    const event = pending
    pending = null
    send(event)
  }
  const relay = (event) => {
    if (event?.kind !== 'assistant_stream') {
      flush()
      emit(event)
      return
    }
    const remaining = waitMs - (Date.now() - lastSentAt)
    if (!lastSentAt || remaining <= 0) {
      pending = null
      if (timer) clearTimeout(timer)
      timer = null
      send(event)
      return
    }
    pending = event
    if (!timer) {
      timer = setTimeout(flush, remaining)
      timer.unref?.()
    }
  }
  relay.flush = flush
  relay.cancel = () => {
    if (timer) clearTimeout(timer)
    timer = null
    pending = null
  }
  return relay
}
