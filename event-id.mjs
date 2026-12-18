import { randomUUID } from 'node:crypto'
import { boundStructuredEvent, STRUCTURED_EVENT_CAP } from './event-bounds.mjs'
import { classifyCodeEvent } from './code-event-contract.mjs'

/* event-id.mjs — stamp a structured event with a stable identity + timestamp
   BEFORE it is logged + broadcast.

   WHY (the duplicate-message bug, 2026-06-19): structured transcript events
   (assistant / tool_result / thinking / result) carry NO id from the Claude
   Agent SDK. The web room's replay-union (src/pages/code/room.jsx, the
   `code-replay` handler) dedupes ONLY by `cid`: an event with a cid is merged
   once; an event WITHOUT a cid is appended unconditionally. So an id-less event
   that arrives both LIVE (`code-event`) and again in a reconnect REPLAY
   (`code-replay`, which re-sends the whole rolling log) is rendered TWICE.
   On mobile a background/foreground or network blip routinely triggers that
   replay — which is exactly when the duplicates appeared.

   Fix at the source: give every structured event a stable `cid` here, once, so
   the live copy and every replayed copy share an id and the room's existing
   cid-union collapses them. Idempotent — never overwrites a cid the client
   already set (chat / whisper / pool / propose carry their own).

   Kept as its own import-safe module so it can be unit-tested
   (bridge/test-structured-cid.mjs); bridge.mjs runs the bridge on import and
   cannot be imported by a test. */
export function stampEvent(evt, gen = randomUUID) {
  if (!evt || typeof evt !== 'object') return evt
  if (typeof evt.ts !== 'number') evt.ts = Date.now()
  if (!evt.cid) evt.cid = gen()
  return evt
}

/* C1 (RT-2): a per-term monotonic, CONTIGUOUS sequence counter. Every event that
   enters a session's replayed log gets `seq = counter.next()`, so the web room can
   replay-from-cursor and dedup by "drop ≤ seqHi" instead of re-merging the whole
   log by cid on every reconnect (see src/pages/code/seqDedup.js).

   THE restart property (what makes Slice 3's between-turns restart dup-free): when a
   bridge restart restores a persisted log, seed the counter from maxSeq(log) so the
   NEXT seq is strictly above every restored seq. Reusing an old seq would make the
   client drop the fresh event as a duplicate. */
export function makeSeqCounter(startAfter = 0) {
  let n = Number.isFinite(startAfter) ? startAfter : 0
  return {
    next: () => ++n,
    bumpTo: (m) => { if (Number.isFinite(m) && m > n) n = m },
    current: () => n,
  }
}

// Kinds the bridge logs for the live transcript but that the WEB treats as
// replay-chrome (src/pages/code/code-constants.js REPLAY_CHROME): filtered out of
// the replay + handled as transient state, never applied as a transcript line. They
// must NOT consume a per-term seq — the client advances its cursor (seqHi) ONLY over
// transcript events, so a seq on one of these would leave a hole in the applied
// sequence → the client sees a false gap → spurious resync storms. So the counter
// skips them and they ride the log seq-less (the client cid-handles/ignores them).
// MUST equal REPLAY_CHROME ∩ {kinds the bridge logs} — guarded by bridge/test-seq.mjs
// S6. (mode/usage/clear/compact/stalled are bridge-chrome and never logged at all, so
// they never reach the counter.) 2026-07-02: models/queue-add/queue-cancel/propose-done/
// update-available were MISSING here — they're bridge-logged but web-filtered, so they
// consumed a seq + set the durable archive floor while the client dropped them, leaving
// the client's oldest RENDERED seq above the floor → a phantom "load earlier history"
// pill on a fresh lane (models fires on every session init) that fetched nothing.
export const NO_SEQ_KINDS = new Set(['system', 'thinking_tokens', 'effort', 'models', 'queue-add', 'queue-cancel', 'propose-done', 'update-available'])
export const seqable = (evt) => {
  if (!evt || typeof evt !== 'object') return false
  return classifyCodeEvent(evt, { strict: false }).known && !NO_SEQ_KINDS.has(evt.kind)
}

// Highest numeric `seq` across a log of events (0 when none) — the floor a restored
// session's counter resumes above.
export function maxSeq(events) {
  if (!Array.isArray(events)) return 0
  let m = 0
  for (const e of events) if (e && typeof e.seq === 'number' && e.seq > m) m = e.seq
  return m
}

// Cap a replay event list to a byte budget so the broadcast frame fits under the
// Realtime size limit. THE BUG (2026-06-26, room XE3IQ): on a fresh reload the client
// sends replay-request with an EMPTY cursor (seqHi=0), so the bridge replied with the
// ENTIRE per-term log — multi-thousand events / multiple MB for an established terminal.
// That frame exceeds Realtime's broadcast size limit and is silently DROPPED (and breaks
// the socket for the rest of the tick, taking small terminals' replays + the CHANNEL_ERROR
// churn down with it). The terminal then never refills and every live event is gap-dropped
// → "messages vanish, agent never responds, only brand-new terminals work".
// Keep the MOST RECENT events that fit: the client's DB transcript snapshot (code_messages
// tx:, last 200) already renders older history, and seqDedup.classifyReplay explicitly
// accepts the seq eviction-jump, so the client's live cursor (seqHi) still reaches current.
// Empirically a ~266KB frame delivered while multi-MB did not; 150KB is a safe margin.
// Always keeps at least the newest event so seqHi can advance even if it alone is oversized.
export const REPLAY_BYTE_BUDGET = 150000
export function capReplayEvents(events, budget = REPLAY_BYTE_BUDGET) {
  if (!Array.isArray(events) || events.length === 0) return events
  let total = 0, i = events.length
  while (i > 0) {
    const sz = JSON.stringify(events[i - 1]).length + 1
    if (i < events.length && total + sz > budget) break
    total += sz
    i--
  }
  return i === 0 ? events : events.slice(i)
}

// A (2026-06-26 follow-up): chunk the replay tail into ORDERED, under-budget frames so
// no event in the recent window is lost (capReplayEvents truncates; this doesn't). Each
// returned chunk is broadcast as its own `code-replay` — seqDedup.classifyReplay applies
// them in order (each chunk is contiguous and seq > seqHi), so the client rebuilds the
// whole window across frames. We keep the MOST RECENT `maxChunks * budget` bytes.
//
// 6 → 14 (2026-06-29): 6 chunks = 900KB, but a real session's full log routinely
// exceeds that (measured: a forge thread = 1.0MB / 7 chunks, a maxed 2000-event
// lane = 1.7MB / 12 chunks), so the OLDEST turns — incl. the user's first prompt —
// were dropped on replay and never reached the client ("not seeing full history of
// terminal N", Max 2026-06-29). The DB transcript snapshot can't cover the gap: it's
// capped at 200 tx events AND the client can only persist what it received, so the
// head only ever lived in this in-memory log. The bridge already hard-caps the log at
// STRUCTURED_LOG_MAX (2000) events ≈ 2.1MB worst case, so 14 chunks (2.1MB) sends the
// WHOLE retained log on a fresh (cursor-0) replay — chunkReplayEvents still only emits
// as many chunks as the log needs, so small sessions are unaffected.
// Returns an array of event-arrays, oldest chunk first; [] when there's nothing to send.
export const REPLAY_MAX_CHUNKS = 14
export function chunkReplayEvents(events, budget = REPLAY_BYTE_BUDGET, maxChunks = REPLAY_MAX_CHUNKS) {
  if (!Array.isArray(events) || events.length === 0) return []
  // Walk newest→oldest accumulating into the current chunk; start a new chunk when the
  // next event would overflow the budget. Stop once we have maxChunks. A lone event
  // larger than the whole budget still gets its own chunk (so seqHi can advance).
  const chunksRev = []   // newest chunk first while building
  let cur = [], curBytes = 0
  for (let i = events.length - 1; i >= 0; i--) {
    const sz = JSON.stringify(events[i]).length + 1
    if (cur.length && curBytes + sz > budget) {
      chunksRev.push(cur)
      if (chunksRev.length >= maxChunks) { cur = null; break }
      cur = [], curBytes = 0
    }
    cur.push(events[i])   // reversed within the chunk for now
    curBytes += sz
  }
  if (cur && cur.length) chunksRev.push(cur)
  // chunksRev is newest-chunk-first, each chunk newest-event-first → reverse both axes
  // to oldest-first so classifyReplay applies them contiguously in arrival order.
  return chunksRev.reverse().map((c) => c.reverse())
}

// ── C-RG1/C-RG4 (2026-07-10): the bridge stamps what it trimmed. ──────────────
// chunkReplayEvents keeps only the newest maxChunks — on a fat lane the OLDEST chunks
// are dropped. Until now that hole was unannounced: classifyReplay accepted the seq
// jump, seqHi leapt past it, and because the client's "load earlier" gate compares its
// OLDEST loaded seq against the archive floor, a hole in the MIDDLE (client holds
// 1..50 ∪ 900..2000) never surfaced a pill and was unrecoverable — silently, forever.
//
// The bridge is the only party that knows. Return the lowest seq we are ACTUALLY
// sending when events below it were withheld AND are recoverable from the durable
// JSONL archive; null when nothing was withheld.
//
// Floor-aware on purpose. The seq counter is per-SESSION, not per-terminal, so a fresh
// lane's first turn legitimately lands at seq > 1 — stamping that would resurrect the
// 2026-07-02 phantom "load earlier" pill (a button that fetches nothing). `cursor` is
// what the client already holds (0 = nothing, and an `ahead` cursor-reset replay must
// pass 0). `archiveOldestSeq` is the durable floor (bridge.mjs entry.archiveOldestSeq).
// Anything at or below max(cursor, floor-1) is not missing: either the client has it,
// or the archive never had it and no affordance could ever fetch it.
export function trimmedBeforeSeq(sentFromSeq, cursor = 0, archiveOldestSeq = null) {
  if (typeof sentFromSeq !== 'number') return null
  const floor = typeof archiveOldestSeq === 'number' ? archiveOldestSeq : 1
  const known = Math.max(cursor || 0, floor - 1)
  return sentFromSeq > known + 1 ? sentFromSeq : null
}

// The lowest transcript seq in an event list (nulls sort out). Chrome events are
// seq-less (NO_SEQ_KINDS) and must not anchor the stamp.
export function firstSeq(events) {
  if (!Array.isArray(events)) return null
  for (const e of events) if (e && typeof e.seq === 'number') return e.seq
  return null
}

// Bound a SINGLE event so it can never overflow a broadcast frame on its own. The worst
// offenders are tool_results carrying inline base64 IMAGES (a 592KB screenshot block) —
// these can't ride a size-capped Realtime broadcast at all (live OR replay). Truncate
// bulky string fields AND replace oversized content blocks (images, huge text) with a
// compact, render-SAFE text placeholder — preserving identity (kind/seq/cid/ts/toolUseId)
// so dedup, ordering, seqHi, and turn structure stay intact. Returns the event UNCHANGED
// (no clone) when it's already small; clones before mutating so the persisted log is never
// touched. (Proper fix for inline images = upload to storage + broadcast a URL — separate.)
export const PER_EVENT_CAP = STRUCTURED_EVENT_CAP
export function boundEventForBroadcast(evt, cap = PER_EVENT_CAP) {
  return boundStructuredEvent(evt, cap)
}

// Detect inline base64 IMAGE blocks on a tool_result event (a screenshot the agent
// produced — content:[{type:'image', source:{type:'base64', media_type, data}}]).
// Returns [{ idx, b64, mediaType }] per base64 image block, or [] when none. Pure +
// import-safe so bridge/test-seq.mjs can exercise it. The bridge uses this to lift
// images OUT of the event (upload to Storage, swap to a {type:'image', path} ref)
// BEFORE the base64 ever enters the persisted log or a broadcast frame — so a
// screenshot renders live AND in replay instead of being stripped to a placeholder
// by boundEventForBroadcast (which stays the fallback for any block we don't lift).
export function inlineImageBlocks(evt) {
  if (!evt || evt.kind !== 'tool_result' || !Array.isArray(evt.content)) return []
  const out = []
  evt.content.forEach((b, idx) => {
    if (b && b.type === 'image' && b.source && b.source.type === 'base64' &&
        typeof b.source.data === 'string' && b.source.data.length) {
      out.push({ idx, b64: b.source.data, mediaType: b.source.media_type || 'image/png' })
    }
  })
  return out
}

// One ordered emission boundary for structured-session events while agent screenshots
// are lifted out of inline base64. This stays import-safe: bridge.mjs owns room/auth
// state; these definitions own deadlines, bounded reservations, ordering, and teardown.
export const SCREENSHOT_OMITTED = '[screenshot omitted — upload failed]'
export const DEFAULT_IMAGE_UPLOAD_TIMEOUT_MS = 15_000
export const DEFAULT_IMAGE_QUEUE_MAX_PENDING = 4
export const DEFAULT_IMAGE_QUEUE_MAX_BYTES = 16_000_000

const sanePositiveInt = (value, fallback) => {
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : fallback
}

export function imageQueueConfig(env = process.env) {
  return {
    uploadTimeoutMs: sanePositiveInt(env.TP_CODE_IMAGE_UPLOAD_TIMEOUT_MS, DEFAULT_IMAGE_UPLOAD_TIMEOUT_MS),
    maxPending: sanePositiveInt(env.TP_CODE_IMAGE_QUEUE_MAX_PENDING, DEFAULT_IMAGE_QUEUE_MAX_PENDING),
    maxBytes: sanePositiveInt(env.TP_CODE_IMAGE_QUEUE_MAX_BYTES, DEFAULT_IMAGE_QUEUE_MAX_BYTES),
  }
}

// Deadline covers fetch AND response parsing. Promise.race is deliberate: AbortSignal is
// still passed to real fetch, but an injected/broken fetch that ignores it cannot pin the
// ordered queue forever. activeUploads lets session teardown cancel the deadline now.
export async function uploadCodeImage({
  webBase,
  room,
  authToken,
  term,
  cid,
  image,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_IMAGE_UPLOAD_TIMEOUT_MS,
  activeUploads = new Set(),
}) {
  const controller = new AbortController()
  let timer = null
  let rejectCancel = null
  let settled = false

  const cancelled = new Promise((_, reject) => { rejectCancel = reject })
  const handle = {
    cancel(reason = new Error('code-image upload cancelled')) {
      if (settled) return
      if (timer) { clearTimeout(timer); timer = null }
      try { controller.abort(reason) } catch { /* AbortController is best-effort */ }
      rejectCancel(reason instanceof Error ? reason : new Error(String(reason)))
    },
  }
  activeUploads.add(handle)
  timer = setTimeout(() => handle.cancel(new Error(`code-image upload timed out after ${timeoutMs}ms`)), timeoutMs)
  timer.unref?.()

  const headers = { 'Content-Type': 'application/json' }
  if (authToken) headers.Authorization = `Bearer ${authToken}`
  const request = (async () => {
    const res = await fetchImpl(`${webBase}/api/code-image`, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({ code: room, term, cid, idx: image.idx, mediaType: image.mediaType, b64: image.b64 }),
    })
    if (!res.ok) throw new Error(`code-image ${res.status}`)
    const { path } = await res.json()
    if (!path) throw new Error('code-image: no path')
    return path
  })()

  try {
    return await Promise.race([request, cancelled])
  } finally {
    settled = true
    if (timer) clearTimeout(timer)
    activeUploads.delete(handle)
  }
}

const encodedImageBytes = (image) => Buffer.byteLength(String(image?.b64 || ''), 'ascii')

function stripRawImages(evt, images, placeholder) {
  for (const image of images) {
    const block = Array.isArray(evt?.content) ? evt.content[image.idx] : null
    if (block?.source?.type === 'base64' || image.b64) {
      evt.content[image.idx] = { type: 'text', text: placeholder }
    }
    image.b64 = ''
  }
}

export class ImageEventQueue {
  constructor({
    upload,
    maxPending = DEFAULT_IMAGE_QUEUE_MAX_PENDING,
    maxBytes = DEFAULT_IMAGE_QUEUE_MAX_BYTES,
    placeholder = SCREENSHOT_OMITTED,
    onUploadError = () => {},
    onOverload = () => {},
  }) {
    if (typeof upload !== 'function') throw new TypeError('ImageEventQueue requires upload')
    this.upload = upload
    this.maxPending = sanePositiveInt(maxPending, DEFAULT_IMAGE_QUEUE_MAX_PENDING)
    this.maxBytes = sanePositiveInt(maxBytes, DEFAULT_IMAGE_QUEUE_MAX_BYTES)
    this.placeholder = placeholder
    this.onUploadError = onUploadError
    this.onOverload = onOverload
    this.pendingCount = 0
    this.pendingBytes = 0
    this.peakPendingCount = 0
    this.peakPendingBytes = 0
    this.activeUploads = new Set()
    this.tasks = new Set()
    this.tail = Promise.resolve()
    this.closed = false
    this.overloadNotified = false
  }

  stats() {
    return {
      pendingCount: this.pendingCount,
      pendingBytes: this.pendingBytes,
      peakPendingCount: this.peakPendingCount,
      peakPendingBytes: this.peakPendingBytes,
      activeUploads: this.activeUploads.size,
      queuedEvents: this.tasks.size,
    }
  }

  enqueue(evt, images, emitTail) {
    if (this.closed || typeof emitTail !== 'function') return false
    const imgs = Array.isArray(images) ? images : []
    const count = imgs.length
    const bytes = imgs.reduce((sum, image) => sum + encodedImageBytes(image), 0)
    const accepted = count > 0 &&
      this.pendingCount + count <= this.maxPending &&
      this.pendingBytes + bytes <= this.maxBytes

    if (count && accepted) {
      for (const image of imgs) {
        image._queueBytes = encodedImageBytes(image)
        image._queueReserved = true
      }
      this.pendingCount += count
      this.pendingBytes += bytes
      this.peakPendingCount = Math.max(this.peakPendingCount, this.pendingCount)
      this.peakPendingBytes = Math.max(this.peakPendingBytes, this.pendingBytes)
    } else if (count) {
      // Critical memory boundary: discard raw base64 BEFORE this event can join a
      // chain blocked behind an earlier upload.
      stripRawImages(evt, imgs, this.placeholder)
      if (!this.overloadNotified) {
        this.overloadNotified = true
        this.onOverload({ count, bytes, maxPending: this.maxPending, maxBytes: this.maxBytes })
      }
    }

    // Preserve the old synchronous fast path when no image upload is ahead of us.
    if (!accepted && this.tasks.size === 0) {
      emitTail(evt)
      return true
    }

    const task = { evt, images: imgs, emitTail, accepted, emitted: false, done: false }
    this.tasks.add(task)
    this.tail = this.tail.catch(() => {}).then(() => this._run(task))
    return true
  }

  async _run(task) {
    if (task.done || this.closed) return
    try {
      if (task.accepted) {
        for (const image of task.images) {
          if (!image._queueReserved || this.closed) continue
          try {
            const path = await this.upload(task.evt, image, this.activeUploads)
            task.evt.content[image.idx] = { type: 'image', path, mediaType: image.mediaType }
          } catch (error) {
            task.evt.content[image.idx] = { type: 'text', text: this.placeholder }
            if (!this.closed) this.onUploadError(error)
          } finally {
            image.b64 = ''
            this._release(image)
          }
        }
      }
      if (!this.closed && !task.emitted) {
        task.emitTail(task.evt)
        task.emitted = true
      }
    } finally {
      task.done = true
      this.tasks.delete(task)
    }
  }

  _release(image) {
    if (!image?._queueReserved) return
    image._queueReserved = false
    this.pendingCount = Math.max(0, this.pendingCount - 1)
    this.pendingBytes = Math.max(0, this.pendingBytes - (image._queueBytes || 0))
    image._queueBytes = 0
  }

  async idle() {
    await this.tail.catch(() => {})
  }

  // Session close/provider switch/shutdown is synchronous. Cancel active deadlines,
  // replace any still-raw image, and flush queued tails in insertion order before the
  // owner persists/deletes the entry. Later promise continuations see done/closed.
  close({ flush = true } = {}) {
    if (this.closed) return
    this.closed = true
    const reason = new Error('code-image queue closed')
    for (const upload of this.activeUploads) upload.cancel(reason)
    this.activeUploads.clear()
    for (const task of this.tasks) {
      stripRawImages(task.evt, task.images, this.placeholder)
      for (const image of task.images) this._release(image)
      if (flush && !task.emitted) {
        try { task.emitTail(task.evt) } catch { /* teardown must continue */ }
        task.emitted = true
      }
      task.done = true
    }
    this.tasks.clear()
    this.pendingCount = 0
    this.pendingBytes = 0
  }
}

// Pure aggregation for the /usage report — replay a session's retained log events and
// fold every completed turn (kind:'result' with usage) into per-model + total token/cost
// sums. No side effects, import-safe (bridge/test-usage-summary.mjs exercises it), so the
// bridge computes /usage by replaying its own durable log — no separate accumulator that a
// restart would drop. `costUsd` is the SDK's total_cost_usd per turn (BYOK estimate).
export function summarizeUsage(logEvents) {
  const results = (Array.isArray(logEvents) ? logEvents : []).filter((e) => e && e.kind === 'result' && e.usage)
  const per = new Map()
  let totalIn = 0, totalOut = 0, totalCost = 0, haveCost = false
  for (const e of results) {
    const u = e.usage || {}
    const inTok = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0)
    const out = u.output_tokens || 0
    const cached = u.cache_read_input_tokens || 0
    const mid = e.model || 'unknown'
    const r = per.get(mid) || { model: mid, in: 0, out: 0, cached: 0 }
    r.in += inTok; r.out += out; r.cached += cached; per.set(mid, r)
    totalIn += inTok; totalOut += out
    if (typeof e.costUsd === 'number') { totalCost += e.costUsd; haveCost = true }
  }
  return { turns: results.length, per: [...per.values()], totalIn, totalOut, totalCost, haveCost }
}

// Does this model id name a Claude/Anthropic model? Used by two callers with the
// same question and NO room for a second opinion:
//   • usageReportLine — token/cost reporting is Claude-only.
//   • providers.mjs/effectiveLaneModel — a lane on a CUSTOM (non-anthropic) provider
//     must never be handed an inherited Claude id; the endpoint 400s on it.
// Exported (not a local const) precisely so there is exactly one definition.
export const claudeish = (m) => /claude|anthropic|opus|sonnet|haiku|fable/i.test(String(m || ''))

// model id → friendly label for the /usage report: claude-opus-4-8 → "Opus 4.8".
// Bridge-local twin of the web's prettyModel (structured.jsx); falls back to the raw id.
// The `[1m]` long-context suffix is PRESERVED. `claude-opus-4-8` and `claude-opus-4-8[1m]`
// are different models on different rates and summarizeUsage keys them apart — collapsing
// both to "Opus 4.8" printed two identical, unattributable rows in one report (real log,
// room 1TV7B59A: `Opus 4.8: 51.8M in … · Opus 4.8: 46.0M in …`). 2026-07-10.
export function prettyModelId (m) {
  if (!m) return 'unknown'
  const raw = String(m)
  const long = /\[1m\]/i.test(raw) ? ' [1m]' : ''
  const mm = raw.match(/(opus|sonnet|haiku|fable)-(\d+)(?:-(\d+))?/i)
  return mm ? `${mm[1][0].toUpperCase()}${mm[1].slice(1)} ${mm[2]}${mm[3] ? '.' + mm[3] : ''}${long}` : raw
}

// Build the ONE ◆ control line the /usage command emits, from the session's model +
// retained log. Pure so the whole command — gate, empty-state, and per-model/total/cost
// formatting — is exercised deterministically (bridge/test-usage-summary.mjs). The bridge
// handler is a thin wrapper: ctlLine(usageReportLine(s.model, s.log)). `sessionModel` is
// the resolved model id the /model state tracks; `logEvents` the session's retained log.
export function usageReportLine (sessionModel, logEvents, { runtime = 'claude' } = {}) {
  const sum = summarizeUsage(logEvents)
  // Gate (Max's ask: "make /usage work if users bridge is on claude llms"). The Code bridge
  // runs the Claude Agent SDK, so a normal lane IS a Claude model — but a session pointed at a
  // non-Claude base URL/model gets a legible line, not a bogus token report. Only assert this
  // when we actually know a model (else a fresh empty session would wrongly trip the gate).
  // A Hermes lane's result events carry the provider's real per-turn usage for whatever
  // model Nous serves, so the gate (a Claude-runtime rule about non-Anthropic base URLs)
  // does not apply there; it used to print "Claude models only" for every Hermes /usage.
  const anyClaude = runtime === 'hermes' || runtime === 'antigravity' || claudeish(sessionModel) || sum.per.some((r) => claudeish(r.model))
  if (!anyClaude && (sessionModel || sum.turns)) return 'usage reporting is available on Claude models only'
  if (!sum.turns) return 'usage · no completed turns yet this session'
  const fmtTok = (n) => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n)
  // Drop models that burned nothing. The SDK stamps a `result` with the resolved id even for
  // turns that spent no tokens (an interrupt, a no-op /compact), so a real report carried dead
  // rows like `opus[1m]: 0 in / 0 out` (room 1TV7B59A). If EVERY row is empty, print them all
  // rather than an eerie modelless line. `total` keys off the printed rows, not the raw set.
  const rows = sum.per.filter((r) => r.in || r.out).length ? sum.per.filter((r) => r.in || r.out) : sum.per
  const perStr = rows.map((r) => {
    const cch = r.cached ? ` (${fmtTok(r.cached)} cached)` : ''
    return `${prettyModelId(r.model)}: ${fmtTok(r.in)} in${cch} / ${fmtTok(r.out)} out`
  }).join(' · ')
  const total = rows.length > 1 ? ` · total ${fmtTok(sum.totalIn)} in / ${fmtTok(sum.totalOut)} out` : ''
  const cost = sum.haveCost ? ` · ~$${sum.totalCost.toFixed(2)} est` : ''
  const turns = `${sum.turns} turn${sum.turns === 1 ? '' : 's'}`
  // No "(no plan/rate-limit meters)" tail any more — the handler appends a second control
  // line built by bridge/plan-meters.mjs from the SDK rate_limit_event (5h/weekly
  // utilization + resets), or the SDK report when no snapshot exists yet. Neither claim
  // belongs on this token/cost line.
  return `usage · ${turns} · ${perStr}${total}${cost}`
}

// Codex exposes exact current-context and lifetime-thread counters in its native
// rollout telemetry. Keep this separate from usageReportLine: Claude result
// events are per turn, while Codex's public turn.completed counters are lifetime
// totals and cannot safely be folded from the retained log.
export function codexUsageReportLine (sessionModel, snapshot) {
  const ctx = snapshot?.context
  const total = snapshot?.total
  if (!ctx || !total) return 'usage · no completed Codex turn yet'
  const fmtTok = (n) => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(Math.round(n || 0))
  const used = Math.max(0, Number(ctx.used) || 0)
  const max = Math.max(0, Number(ctx.max) || 0)
  const pct = max > 0 ? Math.min(100, Math.max(0, Math.round((used / max) * 100))) : 0
  const input = Math.max(0, Number(total.input_tokens) || 0)
  const cached = Math.min(input, Math.max(0, Number(total.cached_input_tokens) || 0))
  const output = Math.max(0, Number(total.output_tokens) || 0)
  return `usage · ${prettyModelId(sessionModel)} · context ${fmtTok(used)}/${fmtTok(max)} (${pct}%) · thread ${fmtTok(input)} processed (${fmtTok(cached)} cached) / ${fmtTok(output)} out`
}

/* The context-carry recap moved to ./recap.mjs (ADR-0010 / S4, 2026-07-09).
 *
 * Why: the WEB CLIENT needs buildRecapFromLog to carry a lane's bridgeless
 * conversation across a bridge wake, and this module imports `node:crypto` —
 * unresolvable in a browser bundle. The pure half lives in an import-free file
 * both sides can load; these re-exports keep every existing bridge-side import
 * (`from './event-id.mjs'`) working untouched, including bridge/recap.test.mjs.
 *
 * recap.mjs must stay in bridge/package.json `files` — event-id.mjs imports it. */
export { CHECKPOINT_CAP, CURRENT_PERSON_REQUEST_MARKER, RECAP_CAP, appendCurrentPersonRequest, buildCheckpointFromLog, buildRecapFromLog, checkpointFactsFromLog, recapHasCheckpoint, resolveCheckpointCarry, resolveIdleRestoreCarry, visibleWorkTurnsFromLog } from './recap.mjs'
