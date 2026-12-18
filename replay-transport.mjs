// Replay transport policy. Reconnects supersede older work for the same viewer,
// and frames are deliberately paced so live events and Stop / permission traffic
// are not trapped behind a multi-megabyte replay burst.

export function requestedReplayIds(entries, terms, priority) {
  const requested = Array.isArray(terms) ? new Set(terms.filter(Boolean)) : null
  return [...entries]
    .filter(([id]) => !requested || requested.has(id))
    .sort(([a], [b]) => a === priority ? -1 : b === priority ? 1 : 0)
}

// A browser may request disjoint visible lanes on different retry schedules.
// Only a replacement for the same lane batch may supersede its pending frames.
export function replayViewerKey(to, viewerId, terms) {
  const browser = typeof viewerId === 'string' ? viewerId.slice(0, 128) : ''
  const lanes = Array.isArray(terms) ? [...new Set(terms.filter(id => typeof id === 'string'))].sort() : null
  return JSON.stringify([to ?? null, browser, lanes])
}

// Match event-id's replay chunk selection without retaining the event arrays.
// Callers can supply a bounded-event size function, then materialize only the
// selected range immediately before sending it.
export function replayChunkRanges(events, { budget = 150000, maxChunks = 14, sizeOf = bytesOf } = {}) {
  if (!Array.isArray(events) || !events.length) return []
  const newestFirst = []
  let end = events.length
  let start = end
  let bytes = 0
  for (let i = events.length - 1; i >= 0; i--) {
    let size = Infinity
    try { size = sizeOf(events[i]) } catch { size = Infinity }
    if (!Number.isFinite(size)) return []
    if (start < end && bytes + size > budget) {
      newestFirst.push([start, end])
      if (newestFirst.length >= maxChunks) break
      end = i + 1
      start = end
      bytes = 0
    }
    start = i
    bytes += size
  }
  if (start < end && newestFirst.length < maxChunks) newestFirst.push([start, end])
  return newestFirst.reverse()
}

const defaultYield = () => new Promise((resolve) => setTimeout(resolve, 0))
const bytesOf = (frame) => { try { return Buffer.byteLength(JSON.stringify(frame)) } catch { return Infinity } }
const accepted = (result) => result === 'ok' || result?.success === true

const iteratorFor = (source) => {
  const value = typeof source === 'function' ? source() : source
  if (value?.[Symbol.asyncIterator]) return value[Symbol.asyncIterator]()
  if (value?.[Symbol.iterator]) return value[Symbol.iterator]()
  return [][Symbol.iterator]()
}

// The source is an iterable (normally a generator), rather than an array. Only a
// single source frame is materialized per active viewer. `maxFrameBytes` reserves
// capacity before calling next(), so actual in-flight bytes never exceed the global
// budget even while two viewers are sending concurrently.
export function createLatestReplayPump({
  send,
  yieldTurn = defaultYield,
  maxViewers = 32,
  maxQueuedBytes = 4 * 1024 * 1024,
  maxConcurrent = 2,
  maxFrameBytes = 256 * 1024,
  maxRetries = 2,
  operationTimeoutMs = 10_000,
  identifyViewer = (viewer) => typeof viewer === 'symbol' ? viewer : String(viewer || '*'),
  onError = null,
} = {}) {
  if (typeof send !== 'function') throw new TypeError('replay pump requires send(frame)')
  const viewers = new Map()
  const recentRequests = new Map()
  const rememberRequest = (key, requestId, generation) => {
    if (!requestId) return
    recentRequests.set(JSON.stringify([String(key), String(requestId)]), { generation, until: Date.now() + 60_000 })
    if (recentRequests.size > 256) recentRequests.delete(recentRequests.keys().next().value)
  }
  let queuedBytes = 0
  let active = 0
  let reservedBytes = 0
  const reservation = Math.min(maxFrameBytes, maxQueuedBytes)

  const operation = (fn, signal) => new Promise((resolve, reject) => {
    const controller = new AbortController()
    let timer
    const finish = (error, value) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      if (error) reject(error); else resolve(value)
    }
    const cancel = () => { controller.abort(); finish(new Error('replay_cancelled')) }
    if (signal.aborted) { cancel(); return }
    signal.addEventListener('abort', cancel, { once: true })
    timer = setTimeout(() => { controller.abort(); finish(new Error('replay_deadline')) }, Math.max(1, operationTimeoutMs))
    Promise.resolve().then(() => { if (controller.signal.aborted) throw new Error('replay_cancelled'); return fn(controller.signal) }).then(value => finish(null, value), error => finish(error))
  })

  const fail = async (viewer, state, reason, error = null) => {
    if (viewers.get(viewer) !== state) return
    viewers.delete(viewer)
    try { await onError?.({ viewer, reason, error }) } catch { /* never leak a rejected replay task */ }
  }

  const start = () => {
    if (active >= maxConcurrent || reservedBytes + reservation > maxQueuedBytes) return
    for (const [viewer, state] of viewers) {
      if (!state.running && !state.scheduled && state.source) {
        state.scheduled = true
        void Promise.resolve().then(() => run(viewer, state))
      }
    }
  }

  const run = async (viewer, state) => {
    state.scheduled = false
    if (viewers.get(viewer) !== state || !state.source || state.running || active >= maxConcurrent || reservedBytes + reservation > maxQueuedBytes) return
    state.running = true
    active += 1
    reservedBytes += reservation
    let bytes = 0
    const generation = state.generation
    const signal = state.controller.signal
    try {
      // Reserve before even an asynchronous next() can allocate its frame.
      const source = state.source
      const next = await operation(() => source.next(), signal)
      if (generation !== state.generation || viewers.get(viewer) !== state) return
      if (next.done) {
        const done = state.onDone
        state.source = null
        state.onDone = null
        if (done) await operation(() => done(), signal)
        if (viewers.get(viewer) === state && generation === state.generation) {
          rememberRequest(viewer, state.requestId, generation)
          viewers.delete(viewer)
        }
        return
      }
      const frame = next.value
      const measured = bytesOf(frame)
      if (!Number.isFinite(measured) || measured > reservation) {
        await fail(viewer, state, 'frame_too_large')
        return
      }
      bytes = measured
      queuedBytes += bytes
      let delivered = false
      let lastError = null
      for (let attempt = 0; attempt <= maxRetries && generation === state.generation; attempt++) {
        try { delivered = accepted(await operation(operationSignal => send(frame, { signal: operationSignal }), signal)) } catch (error) { lastError = error }
        if (delivered) break
        await yieldTurn()
      }
      if (generation !== state.generation || viewers.get(viewer) !== state) return
      if (!delivered) { await fail(viewer, state, 'send_failed', lastError); return }
      await yieldTurn()
    } catch (error) {
      if (generation === state.generation) await fail(viewer, state, 'source_failed', error)
    } finally {
      queuedBytes -= bytes
      reservedBytes -= reservation
      state.running = false
      active -= 1
      if (viewers.get(viewer) === state && !state.source) viewers.delete(viewer)
      start()
    }
  }

  return {
    // Call this before creating a source. A rejected anonymous/stale viewer cannot
    // buy transcript construction CPU or temporary RAM once the room allowance is full.
    canAccept(viewer) {
      const key = identifyViewer(viewer)
      return !!key && (viewers.has(key) || viewers.size < maxViewers)
    },
    enqueue(viewer, source, onDone = null, requestId = null) {
      const key = identifyViewer(viewer)
      if (!key) return { accepted: false, reason: 'invalid_viewer' }
      let state = viewers.get(key)
      if (requestId && state?.requestId === requestId) return { accepted: true, duplicate: true, generation: state.generation }
      // HTTP/socket copies of one request must not abort each other halfway
      // through a transcript. Keep bounded tombstones for delayed duplicates;
      // a client retry uses a fresh ID and can recover a lost response.
      const dedupKey = requestId ? JSON.stringify([String(key), String(requestId)]) : null
      const now = Date.now()
      for (const [id, entry] of recentRequests) if (entry.until <= now) recentRequests.delete(id)
      const duplicate = dedupKey && recentRequests.get(dedupKey)
      if (duplicate) return { accepted: true, duplicate: true, generation: duplicate.generation }
      if (!state && viewers.size >= maxViewers) return { accepted: false, reason: 'viewer_limit' }
      let iterator
      try { iterator = iteratorFor(source) } catch { return { accepted: false, reason: 'invalid_source' } }
      if (!state) { state = { generation: 0, source: null, onDone: null, running: false, scheduled: false }; viewers.set(key, state) }
      state.controller?.abort()
      state.controller = new AbortController()
      state.generation += 1
      state.requestId = requestId
      state.source = iterator
      state.onDone = typeof onDone === 'function' ? onDone : null
      rememberRequest(key, requestId, state.generation)
      start()
      return { accepted: true, generation: state.generation }
    },
    cancel(viewer) {
      const key = identifyViewer(viewer)
      const state = viewers.get(key)
      if (!state) return false
      state.generation += 1
      state.controller?.abort()
      state.source = null
      state.onDone = null
      if (!state.running) viewers.delete(key)
      return true
    },
    // The exact count is intentionally unknowable for a lazy source. A non-zero
    // value is retained for the existing "wait until finished" callers.
    pending(viewer) {
      return viewers.has(identifyViewer(viewer)) ? 1 : 0
    },
    stats: () => ({ viewers: viewers.size, queuedBytes, active, reservedBytes }),
  }
}
