/* ─────────────────────────────────────────────────────────────
   test-history-paging.mjs — guards the durable history archive +
   "load earlier" paging (spec: docs/specs/2026-06-29-code-history-paging.md).
   Run: node bridge/test-history-paging.mjs

   The contract: once an event is logged it survives in the durable
   JSONL for the life of the terminal (the 2000 in-memory cap no longer
   bounds what's recoverable), and a backward page reads older events
   without corrupting anything.
     P1  append then read returns events in order
     P2  seed writes once; a second seed is a no-op (no double-write)
     P3  append after seed keeps appending (no clobber)
     P4  readDurablePage(beforeSeq) returns the slice JUST BEFORE it
     P5  hasMore is true when older events remain, false at the floor
     P6  a page caps at `limit`
     P7  a missing log reads empty (never throws)
   ───────────────────────────────────────────────────────────── */
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hist-'))
process.env.TP_PAIR_ROOT = TMP   // MUST be set before importing the store (read live per call)

const { appendDurableEvents, seedDurableEvents, readDurablePage, readDurableOldestSeq } = await import('./session-store.mjs')

let failures = 0
const ok = (cond, label) => { console.log(`${cond ? '✓' : '✗'} ${label}`); if (!cond) failures++ }
const ev = (seq, text) => ({ kind: 'you', seq, cid: `c${seq}`, text: text || `m${seq}` })
const ROOM = 'TESTROOM', ID = 'term-1'

// P1 — append + read tail
appendDurableEvents(ROOM, ID, [ev(1), ev(2), ev(3)])
let page = readDurablePage(ROOM, ID, null, 100)
ok(page.events.length === 3 && page.events[0].seq === 1 && page.events[2].seq === 3, 'P1 append then read returns events in order')

// P2 — seed is one-shot
const ID2 = 'term-seed'
seedDurableEvents(ROOM, ID2, [ev(1), ev(2)])
seedDurableEvents(ROOM, ID2, [ev(99)])   // must be ignored — file already exists
page = readDurablePage(ROOM, ID2, null, 100)
ok(page.events.length === 2 && !page.events.some(e => e.seq === 99), 'P2 seed writes once; second seed is a no-op')

// P3 — append after seed
appendDurableEvents(ROOM, ID2, [ev(3), ev(4)])
page = readDurablePage(ROOM, ID2, null, 100)
ok(page.events.length === 4 && page.events.map(e => e.seq).join() === '1,2,3,4', 'P3 append after seed keeps appending')

// P4/P5 — backward page by beforeSeq
const ID3 = 'term-page'
appendDurableEvents(ROOM, ID3, Array.from({ length: 10 }, (_, i) => ev(i + 1)))
page = readDurablePage(ROOM, ID3, 6, 3)   // events with seq < 6, newest 3 of them → 3,4,5
ok(page.events.map(e => e.seq).join() === '3,4,5', 'P4 readDurablePage(beforeSeq) returns the slice just before it')
ok(page.hasMore === true, 'P5a hasMore true when older events remain (seq 1,2 still below)')
const floor = readDurablePage(ROOM, ID3, 3, 5)   // seq < 3 → 1,2 ; nothing older
ok(floor.events.map(e => e.seq).join() === '1,2' && floor.hasMore === false, 'P5b hasMore false at the floor')

// P6 — limit cap
const big = readDurablePage(ROOM, ID3, null, 4)   // newest 4 → 7,8,9,10
ok(big.events.length === 4 && big.events.map(e => e.seq).join() === '7,8,9,10', 'P6 page caps at limit')

// P7 — missing log
const none = readDurablePage(ROOM, 'no-such-term', null, 10)
ok(none.events.length === 0 && none.hasMore === false, 'P7 missing log reads empty, never throws')

// P8 — archive floor (drives the client "load earlier" offer)
ok(readDurableOldestSeq(ROOM, ID3) === 1, 'P8a oldestSeq = lowest archived seq')
ok(readDurableOldestSeq(ROOM, 'no-such-term') === null, 'P8b oldestSeq null when no archive (fresh lane → no button)')
// A lane whose archive starts above seq 1 (older turns evicted before the feature) reports
// that higher floor — the client then hides the button once loaded === floor.
const ID4 = 'term-highfloor'
appendDurableEvents(ROOM, ID4, [ev(830), ev(831), ev(832)])
ok(readDurableOldestSeq(ROOM, ID4) === 830, 'P8c oldestSeq reflects an evicted-start lane floor')

// P9 — indexed archives page from the tail instead of synchronously parsing the
// complete history. The sidecar is written by appendDurableEvents.
const ID5 = 'term-indexed'
for (let start = 0; start < 5000; start += 500) appendDurableEvents(ROOM, ID5, Array.from({ length: 500 }, (_, i) => ev(start + i + 1, 'x'.repeat(1000))))
let readBytes = 0
const originalRead = fs.readSync
fs.readSync = function (fd, buffer, ...rest) {
  const value = originalRead.call(this, fd, buffer, ...rest)
  if (value > 0) readBytes += value
  return value
}
const indexed = readDurablePage(ROOM, ID5, null, 200)
fs.readSync = originalRead
ok(indexed.events.length === 200 && readBytes < 1024 * 1024, 'P9 indexed tail page has bounded archive reads')

// P10 — a restart can encounter a missing/corrupt sidecar. Its fallback must use
// the same bounded reverse scan, not fs.readFileSync of the complete archive.
fs.rmSync(path.join(TMP, ROOM, `${ID5}.events.index.json`), { force: true })
readBytes = 0
fs.readSync = function (fd, buffer, ...rest) {
  const value = originalRead.call(this, fd, buffer, ...rest)
  if (value > 0) readBytes += value
  return value
}
const fallback = readDurablePage(ROOM, ID5, null, 200)
fs.readSync = originalRead
ok(fallback.events.length === 200 && fallback.events[0].seq === 4801 && fallback.events.at(-1).seq === 5000 && readBytes < 1024 * 1024,
  'P10 missing-index fallback has bounded reads and keeps latest history')

// P11 — a same-name replacement invalidates a sidecar even when a size-only
// check would accept it. The floor becomes unknown rather than reporting an old
// epoch floor for the new file; paging still reads the replacement safely.
const ID6 = 'term-replaced'
appendDurableEvents(ROOM, ID6, [ev(1), ev(2)])
const replacement = path.join(TMP, ROOM, `${ID6}.replacement`)
fs.writeFileSync(replacement, `${JSON.stringify(ev(9))}\n${JSON.stringify(ev(10))}\n`)
fs.renameSync(replacement, path.join(TMP, ROOM, `${ID6}.events.jsonl`))
const replaced = readDurablePage(ROOM, ID6, null, 10)
ok(replaced.events.map((event) => event.seq).join() === '9,10' && readDurableOldestSeq(ROOM, ID6) === null,
  'P11 replacement invalidates sidecar and never reports a stale epoch floor')

// P12 — F10: a cursor far behind the tail must use the valid sparse index, not
// spend the tail budget and return an empty partial page. Walk every page too,
// because a seek point that merely fixes the first page can still skip a gap.
const ID7 = 'term-deep-index'
seedDurableEvents(ROOM, ID7, Array.from({ length: 10_000 }, (_, i) => ev(i + 1, 'x'.repeat(300))))
readBytes = 0
fs.readSync = function (fd, buffer, ...rest) {
  const value = originalRead.call(this, fd, buffer, ...rest)
  if (value > 0) readBytes += value
  return value
}
const deep = readDurablePage(ROOM, ID7, 101, 100)
fs.readSync = originalRead
ok(deep.events.map((event) => event.seq).join() === Array.from({ length: 100 }, (_, i) => i + 1).join() && deep.hasMore === false && !deep.partial && readBytes < 256 * 1024,
  'P12a indexed deep cursor returns exact oldest page within a bounded seek window')
let cursor = null, seen = []
for (;;) {
  const next = readDurablePage(ROOM, ID7, cursor, 100)
  seen = [...next.events.map((event) => event.seq), ...seen]
  if (!next.hasMore) break
  cursor = next.events[0]?.seq
  if (seen.length > 10_000 || !cursor) break
}
ok(seen.length === 10_000 && seen.every((seq, i) => seq === i + 1), 'P12b repeated indexed pages cover the epoch exactly once without gaps')

// P13 — no sidecar must not synchronously scan a large archive or claim EOF.
// The deferred repair makes the same old cursor available on a later call.
const ID8 = 'term-repair'
seedDurableEvents(ROOM, ID8, Array.from({ length: 10_000 }, (_, i) => ev(i + 1, 'x'.repeat(300))))
fs.rmSync(path.join(TMP, ROOM, `${ID8}.events.index.json`), { force: true })
readBytes = 0
fs.readSync = function (fd, buffer, ...rest) {
  const value = originalRead.call(this, fd, buffer, ...rest)
  if (value > 0) readBytes += value
  return value
}
const repairing = readDurablePage(ROOM, ID8, 101, 100)
fs.readSync = originalRead
ok(repairing.events.length === 0 && repairing.hasMore === true && repairing.partial === true && readBytes <= 1024 * 1024,
  'P13a missing index keeps a deep cursor truthful and bounded while repair runs')
for (let attempt = 0; attempt < 100 && readDurableOldestSeq(ROOM, ID8) == null; attempt++) await new Promise((resolve) => setTimeout(resolve, 10))
const repaired = readDurablePage(ROOM, ID8, 101, 100)
ok(repaired.events.map((event) => event.seq).join() === Array.from({ length: 100 }, (_, i) => i + 1).join() && repaired.hasMore === false && !repaired.partial,
  'P13b deferred index repair restores deep history without a synchronous full scan')

// P14 — UTF-8 content cut by a 64 KiB reverse chunk remains byte-for-byte intact.
const ID9 = 'term-utf8'
const czechEmoji = `Příliš žluťoučký kůň 🧪 ${'x'.repeat(65_500)}`
appendDurableEvents(ROOM, ID9, [ev(1, czechEmoji), ev(2, 'after-boundary')])
const utf8Page = readDurablePage(ROOM, ID9, null, 10)
ok(utf8Page.events[0]?.text === czechEmoji && utf8Page.events[1]?.text === 'after-boundary', 'P14 reverse paging preserves UTF-8 across chunk boundaries')

// P15 — an oversized/torn JSONL record is bounded and marked incomplete rather
// than being accumulated into an unbounded reverse carry or claimed as EOF.
const ID10 = 'term-giant'
appendDurableEvents(ROOM, ID10, [ev(1, 'g'.repeat(300_000)), ev(2, 'survives giant')])
const giant = readDurablePage(ROOM, ID10, null, 10)
ok(giant.events.map((event) => event.seq).join() === '2' && giant.partial === true && giant.hasMore === true && giant.bytesRead <= 1024 * 1024,
  'P15 giant records stay bounded and truthfully partial without losing the readable tail')

try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* noop */ }
console.log(failures ? `\n${failures} FAILED` : '\nall passed')
process.exit(failures ? 1 : 0)
