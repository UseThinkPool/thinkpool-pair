// Routing objects such as Supabase channels are deliberately not part of the
// Realtime wire frame. They can be circular, and including them in a size check
// makes a valid broadcast look infinitely large.

export const makeRoutedRealtimeFrame = (event, payload, channel) => ({ event, payload, channel })

export const realtimeWireBytes = ({ event, payload }) => {
  try { return Buffer.byteLength(JSON.stringify({ event, payload })) } catch { return Infinity }
}

// Prefer the authenticated socket: legitimate terminal source/output can be
// rejected by the HTTP edge's content filter. A superseded viewer stops waiting
// immediately; the SDK's bounded timeout releases any already-sent push.
// Disconnected channels retain the abortable legacy REST fallback.
export async function sendAbortableReplayFrame(channel, { event, payload }, { signal, fetchImpl = fetch } = {}) {
  signal?.throwIfAborted()
  if (channel.channelAdapter?.canPush?.()) {
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal?.addEventListener('abort', abort, { once: true })
      Promise.resolve().then(() => {
        signal?.throwIfAborted()
        return channel.send({ type: 'broadcast', event, payload }, { timeout: 8000 })
      }).then(resolve, reject).finally(() => signal?.removeEventListener('abort', abort))
    })
  }
  // Use the SDK's established batch endpoint. The newer per-event httpSend
  // endpoint requires a Realtime server version that production may not run.
  const url = new URL(channel.broadcastEndpointURL)
  const headers = { apikey: channel.socket.apiKey || '', 'Content-Type': 'application/json' }
  if (channel.socket.accessTokenValue) headers.Authorization = `Bearer ${channel.socket.accessTokenValue}`
  const response = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify({ messages: [{ topic: channel.subTopic, event, payload, private: channel.private }] }), signal })
  try { await response.body?.cancel() } catch { /* body is not part of delivery acknowledgment */ }
  return response.ok ? 'ok' : 'error'
}
