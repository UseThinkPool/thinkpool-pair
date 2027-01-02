/* ─────────────────────────────────────────────────────────────
   session-store.mjs — durable scrollback for structured Claude
   sessions, "file now" tier (no DB). Each structured session's
   event log + its SDK sessionId are written to a per-room file on
   the host (~/.thinkpool-pair/<ROOM>/<id>.json), debounced. On a
   bridge restart the latest session is reloaded: the transcript
   replays immediately, and (if recent) the SDK session resumes so
   the live context survives too. A DB-backed tier comes later.
   ───────────────────────────────────────────────────────────── */

import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { searchableSessionEventText } from './session-search.mjs'
import { SPAWN } from './cross-terminal.mjs'
import { boundStructuredLog } from './event-bounds.mjs'

// TP_PAIR_ROOT override exists for tests + sandboxes so they never touch the real
// ~/.thinkpool-pair store. Read LIVE per call (not captured at module load) so a test
// can point each case at a fresh tempdir after importing this module. Production leaves
// it unset → the real home-dir store.
const ROOT = () => process.env.TP_PAIR_ROOT || path.join(os.homedir(), '.thinkpool-pair')
// Security (audit 2026-07-02): `room` is an external value (a session/code id)
// used as a filesystem path segment. sessions.id is unconstrained TEXT in the
// DB and client-generated, so a crafted id like '../../foo' would otherwise let
// a hostile room write session files OUTSIDE ~/.thinkpool-pair. Contain EVERY
// derived path under ROOT: resolve and refuse if the result escapes. Pair of
// the bridge.mjs startup format check — belt + suspenders.
const dir = (room) => {
  const root = path.resolve(ROOT())
  const target = path.resolve(root, room || 'default')
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`refused: room path escapes sandbox: ${JSON.stringify(room)}`)
  }
  return target
}
const archiveDir = (room) => path.join(dir(room), '.archive')
// A terminal id is also a filename here, and room members choose it (term-open) or ask
// for it (history-page-request). An id like '../OTHERROOM/<id>' stays inside ROOT, so
// the check in dir() cannot catch it: refuse anything that is not a plain name.
export const safeTerminalId = (value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,159}$/.test(value)
const terminalFile = (room, id, suffix) => {
  if (!safeTerminalId(id)) throw new Error(`refused: invalid terminal id: ${JSON.stringify(String(id).slice(0, 80))}`)
  return path.join(dir(room), `${id}${suffix}`)
}
// Only resume the live SDK context for recent sessions — an expired session id
// fails ("No conversation found"); past this window we restore transcript only.
const RESUME_MAX_AGE_MS = 12 * 60 * 60 * 1000
// A live snapshot exists precisely so a live structured lane can survive a bridge
// restart. Keep every lane the bridge can admit. Explicitly closed lanes move to
// .archive/, so closed/history retention stays separate from this live set.
export const LIVE_SESSION_MAX = SPAWN.machineMax

function ensureDir(room) { fs.mkdirSync(dir(room), { recursive: true }) }

// Commit a replacement through a sibling file so a restart never observes a torn
// final record. The temp file is fsynced before the same-directory rename: readers
// see the complete previous value or the complete replacement, never a half-write.
// This is shared by session JSON plus the restart-critical names and PTY metadata.
let tempSerial = 0
let beforeAtomicRenameForTest = null
function atomicCommit(file, contents) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp.${process.pid}.${Date.now()}.${tempSerial++}`)
  let fd = null
  try {
    fd = fs.openSync(tmp, 'wx', 0o600)
    // fs.writeSync may legally write fewer bytes than requested. Never fsync and
    // promote a partial temp file over the last good snapshot.
    const bytes = Buffer.from(contents)
    for (let offset = 0; offset < bytes.length;) {
      const written = fs.writeSync(fd, bytes, offset, bytes.length - offset)
      if (written <= 0) throw new Error(`short write while committing ${file}`)
      offset += written
    }
    fs.fsyncSync(fd)
    fs.closeSync(fd); fd = null
    beforeAtomicRenameForTest?.({ file, tmp })
    fs.renameSync(tmp, file)
    return true
  } catch (error) {
    try { if (fd != null) fs.closeSync(fd) } catch { /* best effort */ }
    try { fs.rmSync(tmp, { force: true }) } catch { /* best effort */ }
    throw error
  }
}
// Direct persistence tests inject a crash-equivalent immediately before rename.
// Production never configures this hook.
export function setAtomicCommitHookForTest(hook) {
  beforeAtomicRenameForTest = typeof hook === 'function' ? hook : null
}
function persistenceError(action, file, error) {
  console.error(`[thinkpool-pair session-store] ${action} failed for ${file}: ${error?.message || error}`)
}
// Move a session file into <room>/.archive/ instead of unlinking it. Archived files
// are OUTSIDE the readdirSync(dir) path loadAll/listRecs read, so a bridge restart
// never resurrects them — but they survive on disk for manual recovery. This is the
// data-loss backstop: a pruned/closed terminal's transcript is always recoverable.
// (2026-06-26: prune used to unlinkSync, permanently destroying older terminals —
// "Blightborne" was lost this way. Named terminals are now additionally immune.)
function archive(room, file) {
  try {
    fs.mkdirSync(archiveDir(room), { recursive: true })
    const base = path.basename(file)
    const dst = path.join(archiveDir(room), `${base}.${Date.now()}`)
    fs.renameSync(file, dst)
    return true
  } catch (error) {
    persistenceError('archive session snapshot', file, error)
    return false
  }
}
const isSessionSnapshotName = (name) => name.endsWith('.json') && !name.endsWith('.events.index.json')
const isSessionSnapshotRecord = (record) => !!(
  record
  && typeof record === 'object'
  && !Array.isArray(record)
  && typeof record.id === 'string'
  && record.id.trim()
)

function listRecs(room) {
  try {
    return fs.readdirSync(dir(room)).filter(isSessionSnapshotName)
      .map((f) => {
        const p = path.join(dir(room), f)
        try {
          const r = JSON.parse(fs.readFileSync(p, 'utf8'))
          // A room directory also contains versioned sidecars. Unknown future
          // `*.json` files must never be interpreted as terminal snapshots:
          // restore callers use `record.id` as a filesystem and Map identity.
          // Keeping the format gate here makes older persisted rooms forward
          // compatible even when a newer bridge adds another JSON sidecar.
          if (!isSessionSnapshotRecord(r)) return null
          // _bt: the rec FILE's creation time — a reliable, monotonic proxy for when the
          // terminal was first opened (overwrites on save don't change it). Used to restore
          // tabs in stable creation order; the persisted openedAt is unreliable because a
          // truncated log's first event ts drifts far from real creation. Load-time only.
          try { const s = fs.statSync(p); r._bt = s.birthtimeMs || s.mtimeMs || 0 } catch { r._bt = 0 }
          return r
        } catch (error) {
          // Keep the damaged file in place for recovery; never silently make a
          // restart look like a deliberately closed lane.
          persistenceError('parse session snapshot', p, error)
          return null
        }
      })
      .filter(Boolean)
  } catch { return [] }
}
function prune(room) {
  try {
    const names = loadNames(room)            // { id: label } — NAMED terminals are immune
    const namedId = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')).id } catch { return null } }
    const files = fs.readdirSync(dir(room)).filter(isSessionSnapshotName)
      .map((f) => {
        const p = path.join(dir(room), f)
        let record = null
        try { record = JSON.parse(fs.readFileSync(p, 'utf8')) } catch { /* damaged snapshots stay in place for recovery */ }
        return isSessionSnapshotRecord(record) ? { p, f, m: record.savedAt || 0 } : null
      })
      .filter(Boolean)
      .sort((a, b) => b.m - a.m)
    // Only UNNAMED sessions are eligible for prune. A named terminal is deliberate
    // user intent (a project) and must never be silently destroyed by churn.
    const prunable = files.filter((x) => { const id = namedId(x.p); return !id || !names[id] })
    prunable.slice(LIVE_SESSION_MAX).forEach((x) => archive(room, x.p))
  } catch (error) { persistenceError('prune live session snapshots', dir(room), error) }
}

// ── Durable append-only event log (unbounded history; the <id>.json snapshot is
// still capped at STRUCTURED_LOG_MAX for fast restart, this is the full archive). ──
// One JSONL per terminal: every transcript event appended once, O(1), never rewritten.
// Powers "load earlier history" paging without holding the whole log in memory.
const eventsLog = (room, id) => terminalFile(room, id, '.events.jsonl')
const eventsIndex = (room, id) => terminalFile(room, id, '.events.index.json')
const PAGE_READ_CHUNK = 64 * 1024
const PAGE_READ_LIMIT = 1024 * 1024
const PAGE_EVENT_LIMIT = 5_000
const PAGE_SEEK_LIMIT = 16 * 1024 * 1024
// Find text in room must reach the first message of a long room. The old 100 ms and
// 8 MB stopped after the newest few hundred events. Every chunk yields to the event
// loop, so the wall clock bounds the total work, not how long anything else waits.
const SEARCH_READ_CHUNK = 64 * 1024
const SEARCH_MAX_BYTES = 1024 * 1024 * 1024
const SEARCH_MAX_EVENTS = 200_000
const SEARCH_MAX_RESULTS = 200
const SEARCH_DEADLINE_MS = 4_000
const MAX_RECORD_BYTES = 256 * 1024
const INDEX_POINT_EVENTS = 64
const INDEX_POINT_BYTES = 128 * 1024
const indexRepairs = new Map()

// A tiny sidecar records the current epoch's byte floor. It is updated with the
// append, so normal paging need not parse an ever-growing archive. Existing
// pre-sidecar logs retain the conservative full-read fallback once, rather than
// guessing an epoch boundary from a truncated tail.
function updateArchiveIndex(room, id, events, initialSize) {
  try {
    const file = eventsIndex(room, id)
    let index = null
    try { index = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { /* new or legacy index */ }
    // A legacy or invalid sidecar cannot safely be extended: its lastSeq might
    // belong to an older epoch. Keep using the bounded no-index reader until a
    // new archive is seeded, rather than inventing a floor and hiding history.
    if (initialSize !== 0 && (!index || index.v !== 3 || index.size !== initialSize)) return
    let size = initialSize
    let lastSeq = Number.isFinite(index?.lastSeq) ? index.lastSeq : null
    let epochStart = Number.isFinite(index?.epochStart) ? index.epochStart : initialSize
    let oldestSeq = Number.isFinite(index?.oldestSeq) ? index.oldestSeq : null
    let points = Array.isArray(index?.points) ? index.points.filter((point) => Number.isFinite(point?.seq) && Number.isFinite(point?.offset)) : []
    for (const event of events) {
      const lineBytes = Buffer.byteLength(JSON.stringify(event)) + 1
      const seq = event?.seq
      if (typeof seq === 'number') {
        if (lastSeq != null && seq <= lastSeq) { epochStart = size; oldestSeq = seq; points = [] }
        else if (oldestSeq == null) oldestSeq = seq
        const lastPoint = points.at(-1)
        if (!lastPoint || seq - lastPoint.seq >= INDEX_POINT_EVENTS || size - lastPoint.offset >= INDEX_POINT_BYTES) {
          points.push({ seq, offset: size })
        }
        lastSeq = seq
      }
      size += lineBytes
    }
    const stat = fs.statSync(eventsLog(room, id))
    if (stat.size !== size) return
    atomicCommit(file, JSON.stringify({ v: 3, size, epochStart, oldestSeq, lastSeq, points, dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs }))
  } catch { /* append remains durable even if its acceleration sidecar is unavailable */ }
}

// Append events to the durable log. Caller passes only the events it wants kept
// (transcript kinds) — chrome/thinking noise is filtered upstream. Sync append keeps
// strict on-disk order; writes are tiny so the blocking cost is negligible.
export function appendDurableEvents(room, id, events) {
  if (!room || !id || !Array.isArray(events) || !events.length) return
  try {
    ensureDir(room)
    const file = eventsLog(room, id)
    const initialSize = fs.existsSync(file) ? fs.statSync(file).size : 0
    fs.appendFileSync(file, events.map((e) => JSON.stringify(e)).join('\n') + '\n')
    updateArchiveIndex(room, id, events, initialSize)
  } catch { /* noop */ }
}

// One-time seed: if the durable log doesn't exist yet (a terminal that predates this
// feature, or a fresh restart before any new event), write the loaded snapshot as the
// base so the retained window is immediately pageable. No-op once the file exists, so
// reloaded events never double-append (only genuinely-new events ride pushLog → append).
export function seedDurableEvents(room, id, events) {
  if (!room || !id || !Array.isArray(events) || !events.length) return
  try {
    ensureDir(room)
    const f = eventsLog(room, id)
    if (fs.existsSync(f)) return
    fs.writeFileSync(f, events.map((e) => JSON.stringify(e)).join('\n') + '\n')
    updateArchiveIndex(room, id, events, 0)
  } catch { /* noop */ }
}

// Does this bridge hold a durable archive for `id`? The capability half of the
// history-page-request guard (a foreign bridge in a multi-bridge room has no file).
export function hasDurableArchive(room, id) {
  try { return !!room && !!id && fs.existsSync(eventsLog(room, id)) } catch { return false }
}

// Should THIS bridge answer a history-page-request? (pure — tested in test-history-ab.mjs)
//
// Two independent gates, both required:
//  · `payloadHost` — the same targeting guard every other broadcast handler carries
//    (term-open, file-put, code-open, flow-*): a targeted request is for ONE machine.
//  · ownership — no client build to date STAMPS a host on this event, so targeting
//    alone leaves an untargeted request answerable by every bridge in the room. The
//    bridge that doesn't serve the terminal has no archive, replies
//    `{ events: [], hasMore: false }`, and the client reads that first empty page as
//    "no older history" — the load-earlier pill dies and recoverable history looks
//    gone. Only the bridge that actually HOLDS the terminal may speak: a live session,
//    or (a closed lane whose transcript is still on screen) its durable archive.
export function servesHistoryPage({ payloadHost, bridgeName, hasSession, hasArchive }) {
  if (payloadHost && payloadHost !== bridgeName) return false
  return !!(hasSession || hasArchive)
}

// ── Epochs: /clear resets the per-session seq counter (bridge.mjs) but the durable
// archive is append-only and keeps every era. So one file can hold seq 1..500 (pre-clear)
// followed by seq 1..30 (post-clear) — colliding keys. `findIndex(e.seq >= beforeSeq)`
// then anchors in the WRONG era and a page splices two conversations together.
//
// A seq that does not strictly increase over its predecessor is, by construction, a
// counter reset: within one bridge run the counter only climbs, and a restart reseeds it
// from maxSeq(restored log). So the last regression marks the start of the CURRENT epoch,
// and only that epoch is pageable. Everything older is a conversation the user explicitly
// cleared — surfacing it under colliding seqs would be wrong twice over.
//
// This is read-side only: it needs no migration and fixes archives already on disk
// (every user's, right now) as well as ones written from here on.
function readArchiveIndex(room, id) {
  try {
    const log = eventsLog(room, id)
    const index = JSON.parse(fs.readFileSync(eventsIndex(room, id), 'utf8'))
    const stat = fs.statSync(log)
    if (index?.v !== 3 || index.size !== stat.size || index.dev !== stat.dev || index.ino !== stat.ino || index.mtimeMs !== stat.mtimeMs || index.ctimeMs !== stat.ctimeMs || !Number.isFinite(index.epochStart) || index.epochStart < 0 || index.epochStart > stat.size || !Array.isArray(index.points)) return null
    return index
  } catch { return null }
}

const safePageLimit = (limit) => Math.max(1, Math.min(200, Number(limit) || 200))

const archiveSignature = (stat) => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`

// Split only on the JSONL byte delimiter. Decoding a 64 KiB buffer before it is
// joined to its neighbour corrupts a multi-byte character cut by that boundary.
function consumeForwardLines(state, buffer, offset, onLine) {
  let data = buffer
  let base = offset
  if (state.discarding) {
    const newline = data.indexOf(0x0a)
    if (newline < 0) return
    data = data.subarray(newline + 1)
    base += newline + 1
    state.discarding = false
  }
  if (state.carry.length) {
    data = Buffer.concat([state.carry, data])
    base = state.carryOffset
    state.carry = Buffer.alloc(0)
  }
  let cursor = 0
  while (true) {
    const newline = data.indexOf(0x0a, cursor)
    if (newline < 0) break
    const line = data.subarray(cursor, newline)
    if (line.length <= MAX_RECORD_BYTES) onLine(line, base + cursor)
    cursor = newline + 1
  }
  const rest = data.subarray(cursor)
  if (rest.length > MAX_RECORD_BYTES) {
    state.carry = Buffer.alloc(0)
    state.discarding = true
  } else {
    state.carry = Buffer.from(rest)
    state.carryOffset = base + cursor
  }
}

async function repairArchiveIndex(room, id, expected) {
  const log = eventsLog(room, id)
  let fd
  try {
    const initial = await fs.promises.stat(log)
    if (archiveSignature(initial) !== expected) return
    fd = await fs.promises.open(log, 'r')
    const state = { carry: Buffer.alloc(0), carryOffset: 0, discarding: false }
    let offset = 0, epochStart = 0, oldestSeq = null, lastSeq = null, points = []
    const accept = (line, lineOffset) => {
      let event
      try { event = JSON.parse(line.toString('utf8')) } catch { return }
      if (typeof event?.seq !== 'number') return
      if (lastSeq != null && event.seq <= lastSeq) { epochStart = lineOffset; oldestSeq = event.seq; points = [] }
      else if (oldestSeq == null) oldestSeq = event.seq
      const lastPoint = points.at(-1)
      if (!lastPoint || event.seq - lastPoint.seq >= INDEX_POINT_EVENTS || lineOffset - lastPoint.offset >= INDEX_POINT_BYTES) {
        points.push({ seq: event.seq, offset: lineOffset })
      }
      lastSeq = event.seq
    }
    while (offset < initial.size) {
      const size = Math.min(PAGE_READ_CHUNK, initial.size - offset)
      const buffer = Buffer.allocUnsafe(size)
      const { bytesRead } = await fd.read(buffer, 0, size, offset)
      if (!bytesRead) break
      consumeForwardLines(state, buffer.subarray(0, bytesRead), offset, accept)
      offset += bytesRead
      await afterEventLoopTurn()
    }
    if (!state.discarding && state.carry.length) accept(state.carry, state.carryOffset)
    const current = await fs.promises.stat(log)
    if (archiveSignature(current) !== expected) return
    atomicCommit(eventsIndex(room, id), JSON.stringify({ v: 3, size: current.size, epochStart, oldestSeq, lastSeq, points, dev: current.dev, ino: current.ino, mtimeMs: current.mtimeMs, ctimeMs: current.ctimeMs }))
    return true
  } catch { /* a later page request may make the bounded second attempt */ } finally {
    try { await fd?.close() } catch { /* noop */ }
  }
}

// Legacy sidecars have no seek points. Repair them outside the synchronous page
// path, at most twice for the same immutable file identity. Until it completes,
// callers receive the bounded tail result with `partial: true`, never a false EOF.
function queueArchiveIndexRepair(room, id) {
  let stat
  try { stat = fs.statSync(eventsLog(room, id)) } catch { return }
  const signature = archiveSignature(stat)
  const key = `${room}\u0000${id}`
  const prior = indexRepairs.get(key)
  if (prior?.signature === signature && (prior.active || prior.attempts >= 2)) return
  const attempts = prior?.signature === signature ? prior.attempts + 1 : 1
  indexRepairs.set(key, { signature, attempts, active: true })
  void afterEventLoopTurn().then(async () => {
    const repaired = await repairArchiveIndex(room, id, signature)
    const current = indexRepairs.get(key)
    if (current?.signature === signature) {
      if (repaired) indexRepairs.delete(key)
      else indexRepairs.set(key, { ...current, active: false })
    }
  })
}

function reverseLineBuffers(buffer, carry, discarding = false) {
  // A record larger than MAX_RECORD_BYTES is intentionally skipped. In reverse,
  // discard back to its opening newline before resuming normal line assembly.
  if (discarding) {
    const newline = buffer.lastIndexOf(0x0a)
    if (newline < 0) return { carry: Buffer.alloc(0), lines: [], discarding: true }
    return reverseLineBuffers(buffer.subarray(0, newline + 1), Buffer.alloc(0))
  }
  const data = carry.length ? Buffer.concat([buffer, carry]) : buffer
  const first = data.indexOf(0x0a)
  if (first < 0) {
    if (data.length > MAX_RECORD_BYTES) return { carry: Buffer.alloc(0), lines: [], discarding: true }
    return { carry: Buffer.from(data), lines: [], discarding: false }
  }
  const nextCarry = Buffer.from(data.subarray(0, first))
  const lines = []
  let cursor = first + 1
  while (true) {
    const newline = data.indexOf(0x0a, cursor)
    if (newline < 0) break
    lines.push(data.subarray(cursor, newline))
    cursor = newline + 1
  }
  lines.push(data.subarray(cursor))
  return { carry: nextCarry.length > MAX_RECORD_BYTES ? Buffer.alloc(0) : nextCarry, lines, discarding: nextCarry.length > MAX_RECORD_BYTES }
}

// Reverse scanning lets the common tail page stop after one or two chunks. The
// no-index path uses the same budget and detects a seq reset while walking back,
// so a restart with a missing sidecar neither allocates the archive nor leaks a
// cleared epoch. `partial` is additive metadata for callers that can expose it.
function boundedTailPage(room, id, beforeSeq, rawLimit, index) {
  const limit = safePageLimit(rawLimit)
  const file = eventsLog(room, id)
  const size = fs.statSync(file).size
  const floor = index?.epochStart || 0
  const point = beforeSeq == null ? null : index?.points.find((entry) => entry.seq > beforeSeq)
  let end = point?.offset ?? size, carry = Buffer.alloc(0), discarding = false, bytes = 0, sought = 0, events = 0, found = []
  let newestSeq = null, epochBoundary = false, budgetHit = false
  const fd = fs.openSync(file, 'r')
  try {
    while (end > floor && bytes < PAGE_READ_LIMIT && events < PAGE_EVENT_LIMIT && found.length <= limit) {
      const start = Math.max(floor, end - Math.min(PAGE_READ_CHUNK, PAGE_READ_LIMIT - bytes))
      const buffer = Buffer.alloc(end - start)
      fs.readSync(fd, buffer, 0, buffer.length, start)
      // A seek point lies just past the page, but the records in between can be larger
      // than the whole budget. Getting to the first wanted event must not spend it.
      if (!point || found.length || (sought += buffer.length) > PAGE_SEEK_LIMIT) bytes += buffer.length
      const split = reverseLineBuffers(buffer, carry, discarding)
      carry = split.carry
      discarding = split.discarding
      for (let i = split.lines.length - 1; i >= 0; i--) {
        const line = split.lines[i]
        if (!line.length) continue
        try {
          if (line.length > MAX_RECORD_BYTES) { budgetHit = true; continue }
          const event = JSON.parse(line.toString('utf8'))
          events++
          // In reverse, an equal-or-larger seq belongs to the previous epoch.
          // Do not process it, even when a stale/missing index forced this path.
          if (typeof event?.seq === 'number') {
            if (newestSeq != null && event.seq >= newestSeq) { epochBoundary = true; break }
            newestSeq = event.seq
          }
          if (beforeSeq == null || event?.seq == null || event.seq < beforeSeq) found.push(event)
        } catch { /* torn final line */ }
        if (found.length > limit) break
      }
      if (epochBoundary || found.length > limit) break
      end = start
    }
    if (end === floor && discarding) budgetHit = true
    if (end === floor && carry.length && !epochBoundary && found.length <= limit) try {
      if (carry.length > MAX_RECORD_BYTES) budgetHit = true
      else {
        const event = JSON.parse(carry.toString('utf8'))
        events++
        if (typeof event?.seq === 'number' && newestSeq != null && event.seq >= newestSeq) epochBoundary = true
        else if (beforeSeq == null || event?.seq == null || event.seq < beforeSeq) found.push(event)
      }
    } catch { /* torn line */ }
  } finally { fs.closeSync(fd) }
  if (end > floor && (bytes >= PAGE_READ_LIMIT || events >= PAGE_EVENT_LIMIT)) budgetHit = true
  const hasMore = budgetHit || found.length > limit || (!epochBoundary && end > floor)
  return { events: found.slice(0, limit).reverse(), hasMore, ...(budgetHit ? { partial: true, bytesRead: bytes, eventsRead: events } : {}) }
}

// The archive FLOOR: the lowest transcript seq durably stored for this terminal *in the
// current epoch*. The client compares its oldest loaded seq against this — only OFFER
// "load earlier" when there genuinely are older events in the archive (vs a fresh lane
// whose first turn happens to land at seq > 1, or an evicted-but-unarchived gap).
// null = no archive.
export function readDurableOldestSeq(room, id) {
  try {
    const index = readArchiveIndex(room, id)
    if (index) return index.oldestSeq ?? null
    if (fs.existsSync(eventsLog(room, id))) queueArchiveIndexRepair(room, id)
    // Without a trustworthy sidecar the actual floor could be arbitrarily far
    // back. Returning null is truthful and prevents a phantom load-earlier pill.
    return null
  } catch { return null }
}

// Read a backward page: events with transcript seq < beforeSeq (newest `limit` of
// them, no-seq chrome interleaved by file order preserved). Returns { events, hasMore }.
// beforeSeq null → the newest `limit` events (the tail). hasMore = there is older still.
// Never reads below the current epoch — see epochStart.
export function readDurablePage(room, id, beforeSeq, limit = 200) {
  try {
    const index = readArchiveIndex(room, id)
    if (!fs.existsSync(eventsLog(room, id))) return { events: [], hasMore: false }
    if (!index) queueArchiveIndexRepair(room, id)
    return boundedTailPage(room, id, beforeSeq, limit, index)
  } catch { return { events: [], hasMore: false } }
}

// Full-history counterpart to readDurablePage. Search only conversational rows
// (the shared matcher excludes tool/chrome mechanics), and only the current
// epoch so /clear keeps its existing boundary. The bridge returns compact result
// records rather than whole events, which keeps a broad query under Realtime's
// frame ceiling.
const searchResultOrder = (a, b) =>
  (Number(a.ts) || 0) - (Number(b.ts) || 0) ||
  String(a.termName || '').localeCompare(String(b.termName || '')) ||
  (Number(a.seq) || 0) - (Number(b.seq) || 0)

// Nearly all archive bytes are tool calls and their output, which search never shows.
// Recognise those records by their first bytes and take the seq from their last ones,
// without parsing them. null = not one of them, or not sure: parse it.
const TOOL_RESULT_HEAD = Buffer.from('{"kind":"tool_result",')
const ASSISTANT_HEAD = Buffer.from('{"kind":"assistant",')
const TEXT_BLOCK = Buffer.from('"type":"text"')
const startsWith = (line, head) => line.length > head.length && line.subarray(0, head.length).equals(head)
function unsearchableSeq(line) {
  if (!startsWith(line, TOOL_RESULT_HEAD) && !(startsWith(line, ASSISTANT_HEAD) && !line.includes(TEXT_BLOCK))) return null
  const seq = /,"seq":(\d+)\}$/.exec(line.toString('latin1', Math.max(0, line.length - 40)))
  return seq ? Number(seq[1]) : null
}

const afterEventLoopTurn = () => new Promise((resolve) => setImmediate(resolve))

// The bridge must await this. Reads are chunked through fs.promises and yield after
// each chunk, so a room-wide search cannot monopolize the event loop or allocate an
// unbounded archive. Bounds are reported as partial/truncated rather than silently
// presenting an incomplete result set as exhaustive.
export async function searchDurableSessionEventsAsync(room, terminals, query, options = {}) {
  const needle = String(query || '').trim().toLocaleLowerCase()
  if (!needle) return { results: [], truncated: false, partial: false, bytesRead: 0, eventsRead: 0 }
  const limit = Math.max(1, Math.min(SEARCH_MAX_RESULTS, Number(options.limit) || SEARCH_MAX_RESULTS))
  const maxBytes = Math.max(SEARCH_READ_CHUNK, Math.min(SEARCH_MAX_BYTES, Number(options.maxBytes) || SEARCH_MAX_BYTES))
  const maxEvents = Math.max(1, Math.min(SEARCH_MAX_EVENTS, Number(options.maxEvents) || SEARCH_MAX_EVENTS))
  const deadlineMs = Math.max(1, Math.min(5_000, Number(options.deadlineMs) || SEARCH_DEADLINE_MS))
  const deadline = Date.now() + deadlineMs
  // `partial`: something was left out. `stop`: the budget is spent, so read no further.
  // One oversized record is only the first: the other terminals still get searched.
  const state = { bytes: 0, events: 0, partial: false, truncated: false, stop: false }
  const stop = () => { state.partial = true; state.stop = true }
  const results = [], seen = new Set()
  let resultBytes = 2
  const add = (event, terminal, row) => {
    const text = searchableSessionEventText(event)
    if (!text || !text.toLocaleLowerCase().includes(needle)) return
    const anchor = event.cid || (Number.isSafeInteger(event.seq) ? `seq:${event.epoch || 0}:${event.seq}` : `row:${row}`)
    const key = `${terminal.term}:${anchor}`
    if (seen.has(key)) return
    seen.add(key)
    const match = text.toLocaleLowerCase().indexOf(needle)
    const excerpt = text.slice(Math.max(0, match - 240), Math.min(text.length, match + needle.length + 560))
    const result = { key, term: terminal.term, termName: terminal.termName || 'terminal', cid: event.cid || null, seq: Number.isSafeInteger(event.seq) ? event.seq : null, epoch: Number.isSafeInteger(event.epoch) ? event.epoch : 0, ts: Number(event.ts) || 0, kind: event.kind, by: event.by || null, text: excerpt }
    const bytes = Buffer.byteLength(JSON.stringify(result)) + 1
    if (resultBytes + bytes > 120_000) { state.truncated = true; stop(); return }
    resultBytes += bytes
    results.push(result)
    results.sort(searchResultOrder)
    if (results.length > limit) { resultBytes -= Buffer.byteLength(JSON.stringify(results.pop())) + 1; state.truncated = true }
  }
  try {
    for (const input of terminals || []) {
      const term = String(input?.term || '')
      if (!safeTerminalId(term) || state.stop) continue
      const terminal = { term, termName: input.termName || 'terminal' }
      const file = eventsLog(room, term)
      let stat
      try { stat = await fs.promises.stat(file) } catch { continue }
      const index = readArchiveIndex(room, term)
      if (!index) queueArchiveIndexRepair(room, term)
      const floor = index?.epochStart || 0
      let end = stat.size, carry = Buffer.alloc(0), discarding = false, newestSeq = null, epochBoundary = false, row = 0
      let fd
      try {
        fd = await fs.promises.open(file, 'r')
        while (end > floor && !epochBoundary && !state.stop) {
          if (options.cancelled?.() || state.bytes >= maxBytes || state.events >= maxEvents || Date.now() >= deadline) { stop(); break }
          const size = Math.min(SEARCH_READ_CHUNK, end - floor, maxBytes - state.bytes)
          if (size <= 0) { stop(); break }
          const start = end - size
          const buffer = Buffer.allocUnsafe(size)
          const { bytesRead } = await fd.read(buffer, 0, size, start)
          state.bytes += bytesRead
          const split = reverseLineBuffers(buffer.subarray(0, bytesRead), carry, discarding)
          carry = split.carry
          discarding = split.discarding
          for (let i = split.lines.length - 1; i >= 0; i--) {
            const line = split.lines[i]
            if (!line.length) continue
            if (line.length > MAX_RECORD_BYTES) { state.partial = true; continue }
            const skippedSeq = unsearchableSeq(line)
            let event
            if (skippedSeq != null) event = { seq: skippedSeq }
            else try { event = JSON.parse(line.toString('utf8')) } catch { continue }
            state.events++; row++
            if (typeof event?.seq === 'number') {
              if (newestSeq != null && event.seq >= newestSeq) { epochBoundary = true; break }
              newestSeq = event.seq
            }
            add(event, terminal, row)
            if (state.stop || state.events >= maxEvents) { stop(); break }
          }
          end = start
          // A 16 KiB chunk bounds parsing work. Yield explicitly
          // even when storage is hot so timers and incoming bridge traffic run.
          await afterEventLoopTurn()
        }
        // The first split fragment is held as carry because every other chunk
        // begins mid-line. At the physical floor it is a complete first record.
        if (discarding) state.partial = true
        if (!state.stop && !epochBoundary && end === floor && carry.length) {
          if (carry.length > MAX_RECORD_BYTES) state.partial = true
          else {
            try {
              const event = JSON.parse(carry.toString('utf8'))
              state.events++; row++
              if (typeof event?.seq === 'number' && newestSeq != null && event.seq >= newestSeq) epochBoundary = true
              else add(event, terminal, row)
            } catch { /* torn first/final record */ }
          }
        }
      } finally { await fd?.close() }
      if (!epochBoundary && end > floor) state.partial = true
    }
  } catch { state.partial = true }
  if (state.partial) state.truncated = true
  return { results, truncated: state.truncated, partial: state.partial, bytesRead: state.bytes, eventsRead: state.events, deadlineMs }
}

// Compatibility adapter for direct callers that have not yet moved onto the
// async bridge path. It is deliberately non-blocking and truthfully partial.
export function searchDurableSessionEvents() {
  return { results: [], truncated: true, partial: true, bytesRead: 0, eventsRead: 0 }
}

const timers = new Map()
function write(room, id, data) {
  let file = null
  try {
    file = terminalFile(room, id, '.json')
    ensureDir(room)
    const log = Array.isArray(data?.log) ? boundStructuredLog(data.log) : data?.log
    atomicCommit(file, JSON.stringify({ ...data, ...(log ? { log } : {}), id, savedAt: Date.now() }))
    prune(room)
    return true
  } catch (error) {
    persistenceError('write session snapshot', file, error)
    return false
  }
}
// Debounced — events arrive in bursts; one write per ~1.5s is plenty.
export function saveSession(room, id, data) {
  clearTimeout(timers.get(id))
  timers.set(id, setTimeout(() => write(room, id, data), 1500))
}
export function flushSession(room, id, data) { clearTimeout(timers.get(id)); return write(room, id, data) }
// User-initiated close: cancel any pending debounced save and move the on-disk
// record to .archive/ so a later loadAll() (bridge restart) can't resurrect a
// closed terminal — but the transcript stays recoverable. PTY ids never have an
// <id>.json (they use the .pty-id dotfile), so this no-ops harmlessly for them.
export function deleteSession(room, id) {
  clearTimeout(timers.get(id)); timers.delete(id)
  let p = null
  try { p = terminalFile(room, id, '.json'); return !fs.existsSync(p) || archive(room, p) }
  catch (error) { persistenceError('archive closed session snapshot', p, error); return false }
}

// Scheduled outcomes use a separate host outbox from live session snapshots.
// A person may close the visible terminal while its idempotent database finish
// is retrying; keeping the intent here lets a restart complete that write without
// loadAll() resurrecting the deliberately closed terminal.
const scheduledOutcomesFile = (room) => path.join(dir(room), '.scheduled-outcomes')
const safeRunId = (value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,159}$/.test(value)
const readScheduledOutcomeMap = (room) => {
  try {
    const value = JSON.parse(fs.readFileSync(scheduledOutcomesFile(room), 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch { return {} }
}
// Pending entries from the original format are raw intents. Once the database
// finish and recorded session snapshot are both durable, replace that raw entry
// with a versioned acknowledgement tombstone before attempting deletion. The
// tombstone is intentionally independent of the live/archived session record:
// restart recovery can therefore identify an acknowledged exact run and retry
// deletion only, without issuing another finish RPC or reclassifying its result.
const scheduledOutcomeRecord = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  if (value.v === 1 && value.state === 'acknowledged') {
    const intent = value.intent
    return intent && typeof intent === 'object' && !Array.isArray(intent) &&
      safeRunId(intent.runId) && value.runId === intent.runId
      ? { intent, acknowledged: true }
      : null
  }
  return safeRunId(value.runId) ? { intent: value, acknowledged: false } : null
}
export function savePendingScheduledOutcome(room, terminalId, intent) {
  if (!safeTerminalId(terminalId) || !intent || typeof intent !== 'object' || Array.isArray(intent) || !safeRunId(intent.runId)) return false
  try {
    ensureDir(room)
    const pending = readScheduledOutcomeMap(room)
    pending[terminalId] = intent
    atomicCommit(scheduledOutcomesFile(room), JSON.stringify(pending))
    return true
  } catch (error) {
    persistenceError('write scheduled outcome outbox', scheduledOutcomesFile(room), error)
    return false
  }
}
export function loadPendingScheduledOutcomes(room) {
  return Object.entries(readScheduledOutcomeMap(room))
    .map(([terminalId, value]) => ({ terminalId, record: scheduledOutcomeRecord(value) }))
    .filter(({ terminalId, record }) => safeTerminalId(terminalId) && record)
    .map(({ terminalId, record }) => ({
      terminalId,
      intent: record.intent,
      ...(record.acknowledged ? { acknowledged: true } : {}),
    }))
    .slice(0, LIVE_SESSION_MAX)
}
export function loadPendingScheduledOutcome(room, terminalId) {
  if (!safeTerminalId(terminalId)) return null
  return scheduledOutcomeRecord(readScheduledOutcomeMap(room)[terminalId])?.intent || null
}
export function acknowledgePendingScheduledOutcome(room, terminalId, runId) {
  if (!safeTerminalId(terminalId) || !safeRunId(runId)) return false
  try {
    const pending = readScheduledOutcomeMap(room)
    const record = scheduledOutcomeRecord(pending[terminalId])
    if (!record || record.intent.runId !== runId) return false
    if (record.acknowledged) return true
    pending[terminalId] = {
      v: 1,
      state: 'acknowledged',
      runId,
      intent: record.intent,
    }
    atomicCommit(scheduledOutcomesFile(room), JSON.stringify(pending))
    return true
  } catch (error) {
    persistenceError('acknowledge scheduled outcome outbox', scheduledOutcomesFile(room), error)
    return false
  }
}
export function deletePendingScheduledOutcome(room, terminalId) {
  if (!safeTerminalId(terminalId)) return false
  try {
    const pending = readScheduledOutcomeMap(room)
    if (!(terminalId in pending)) return true
    delete pending[terminalId]
    if (Object.keys(pending).length) atomicCommit(scheduledOutcomesFile(room), JSON.stringify(pending))
    else fs.rmSync(scheduledOutcomesFile(room), { force: true })
    return true
  } catch (error) {
    persistenceError('delete scheduled outcome outbox', scheduledOutcomesFile(room), error)
    return false
  }
}

// A database acknowledgement is not locally committed until the corresponding
// live-session snapshot has synchronously recorded scheduleOutcomeRecorded=true
// AND the exact outbox is durably marked acknowledged. Keep deletion behind both
// barriers so a restart always sees one of:
//   1. pending outbox intent to replay idempotently;
//   2. an acknowledged outbox tombstone to delete only; or
//   3. a recorded session snapshot with no outbox.
// `flushRecordedSnapshot` is intentionally injected by bridge.mjs because only
// the live entry can produce its complete session payload.
export function commitRecordedScheduledOutcome(room, terminalId, flushRecordedSnapshot) {
  let snapshotRecorded = false
  try {
    snapshotRecorded = typeof flushRecordedSnapshot === 'function' && flushRecordedSnapshot() === true
  } catch (error) {
    persistenceError('record scheduled outcome in session snapshot', path.join(dir(room), `${terminalId}.json`), error)
  }
  if (!snapshotRecorded) return { ok: false, snapshotRecorded: false, outboxAcknowledged: false, outboxDeleted: false }
  const intent = loadPendingScheduledOutcome(room, terminalId)
  const outboxAcknowledged = acknowledgePendingScheduledOutcome(room, terminalId, intent?.runId)
  if (!outboxAcknowledged) return { ok: false, snapshotRecorded: true, outboxAcknowledged: false, outboxDeleted: false }
  const outboxDeleted = deletePendingScheduledOutcome(room, terminalId)
  return { ok: outboxDeleted, snapshotRecorded: true, outboxAcknowledged: true, outboxDeleted }
}

// Most-recently-saved structured session for the room (drives attached restore).
export function loadLatest(room) {
  const recs = listRecs(room).sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0))
  return recs[0] || null
}
export function canResume(rec) {
  return !!(rec && rec.sessionId && rec.savedAt && (Date.now() - rec.savedAt) < RESUME_MAX_AGE_MS)
}

// EVERY saved session for the room, oldest→newest (so tabs reappear in order).
// Drives resume-ALL on a bridge restart — without this only the latest session
// came back and every backgrounded terminal died on restart despite its state
// sitting on disk. Bounded by LIVE_SESSION_MAX, exactly the admission capacity.
export function loadAll(room) {
  return listRecs(room).sort((a, b) => (a.savedAt || 0) - (b.savedAt || 0))
}

// Closed terminal snapshots stay recoverable under .archive/. Past-work search
// reads only these already-bounded snapshots, never the unbounded JSONL logs.
export function loadArchived(room, limit = 40) {
  try {
    return fs.readdirSync(archiveDir(room))
      .map((name) => {
        const file = path.join(archiveDir(room), name)
        try {
          const stat = fs.statSync(file)
          if (!stat.isFile()) return null
          const record = JSON.parse(fs.readFileSync(file, 'utf8'))
          return record && Array.isArray(record.log) ? { ...record, _archivedAt: stat.mtimeMs || 0 } : null
        } catch { return null }
      })
      .filter(Boolean)
      .sort((a, b) => (b._archivedAt || b.savedAt || 0) - (a._archivedAt || a.savedAt || 0))
      .slice(0, Math.max(1, Math.min(100, Number(limit) || 40)))
  } catch {
    return []
  }
}

// Last PTY terminal id auto-opened for an attached command. A reconnecting
// bridge reuses it so it re-attaches to the SAME terminal tab instead of
// minting a fresh UUID and breeding a new dormant "Terminal N" each restart.
// Stored as a dotfile (NOT *.json) so it never lands in listRecs/loadLatest.
const ptyFile = (room) => path.join(dir(room), '.pty-id')
export function loadPtyId(room) {
  try { return fs.readFileSync(ptyFile(room), 'utf8').trim() || null } catch { return null }
}
export function savePtyId(room, id) {
  const file = ptyFile(room)
  try { ensureDir(room); atomicCommit(file, String(id)); return true }
  catch (error) { persistenceError('write PTY id', file, error); return false }
}

// Per-room terminal display names (terminal id -> label), set via the web's
// `term-rename` broadcast. This is what makes a rename CROSS-DEVICE + survive a
// bridge restart: names were previously web-localStorage only + a live broadcast,
// so a device that joined later (or a second machine) saw none of them. The bridge
// stores them here and includes them in every announce. Stored as a single dotfile
// (NOT *.json) so it never lands in listRecs/loadAll.
const namesFile = (room) => path.join(dir(room), '.names')
export function loadNames(room) {
  const file = namesFile(room)
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {} }
  catch (error) {
    if (error?.code !== 'ENOENT') persistenceError('parse terminal names', file, error)
    return {}
  }
}
export function saveNames(room, names) {
  const file = namesFile(room)
  try { ensureDir(room); atomicCommit(file, JSON.stringify(names || {})); return true }
  catch (error) { persistenceError('write terminal names', file, error); return false }
}
