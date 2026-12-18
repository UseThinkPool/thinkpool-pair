/* ─────────────────────────────────────────────────────────────
   test-history-ab.mjs — A/B proof for the two latent history bugs
   specced-but-unfixed by the replay-gap lane
   (docs/specs/2026-07-10-replay-gap-honesty.md, "Not fixed here").
   Run: node bridge/test-history-ab.mjs

   Both halves drive the REAL module (bridge/session-store.mjs) against an
   inlined copy of the origin/main behavior, so this can never silently start
   testing the new code against itself.

     BUG 1 · history-page-request had NO ownership guard — the only broadcast
             handler without one. In a multi-bridge room (two Macs on one room;
             the account-supervisor path) the bridge that does NOT serve the
             terminal answers `{ events: [], hasMore: false }`. The client reads
             the first empty page as "no older history", clears the gap, and the
             load-earlier pill dies — recoverable history reads as gone.

     BUG 2 · /clear resets the per-session seq counter but the durable JSONL
             archive is append-only, so post-clear seqs COLLIDE with pre-clear
             lines. readDurablePage's `findIndex(e.seq >= beforeSeq)` anchors in
             the wrong era and splices two different conversations into one page.
             Pre-existing; it predates the replay work. Fixed read-side (epochs)
             so archives already on disk — including Max's — are covered with no
             migration.
   ───────────────────────────────────────────────────────────── */
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'

// Two roots = two machines' disks. TP_PAIR_ROOT is read LIVE per call, so flipping it
// between calls is how one process impersonates two bridges in one room.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hist-ab-a-'))
const TMP_B = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hist-ab-b-'))
process.env.TP_PAIR_ROOT = TMP   // MUST be set before importing the store

const { appendDurableEvents, readDurablePage, readDurableOldestSeq, hasDurableArchive, servesHistoryPage } =
  await import('./session-store.mjs')

let failures = 0
const ok = (cond, label) => { console.log(`${cond ? '✓' : '✗'} ${label}`); if (!cond) failures++ }
const ev = (seq, era) => ({ kind: 'you', seq, cid: `${era}-${seq}`, era, text: `${era} m${seq}` })
const ROOM = 'ABROOM'

/* ═══════════════════════════════════════════════════════════════════════════
   BUG 1 — the missing host/ownership guard on history-page-request
   ═══════════════════════════════════════════════════════════════════════════ */

/* A · PRE-FIX, verbatim from origin/main 8eafe5be (bridge.mjs:2761-2771):
   the handler drops straight into readDurablePage. No host check, no ownership
   check. Every bridge in the room answers. `name` and `sessions` are in scope in
   the real handler and simply never consulted — that IS the bug. */
function legacyHandler({ payload, room }) {
  const id = payload?.term
  if (!id) return null
  const { events, hasMore } = readDurablePage(room, id, Number(payload?.beforeSeq) || null, 200)
  return { events, hasMore }       // ← replies even when this bridge never saw `id`
}

/* B · POST-FIX: the same handler, gated by servesHistoryPage. */
function fixedHandler({ payload, name, sessions, room }) {
  const id = payload?.term
  if (!id) return null
  if (!servesHistoryPage({ payloadHost: payload?.host, bridgeName: name, hasSession: sessions.has(id), hasArchive: hasDurableArchive(room, id) })) return null
  const { events, hasMore } = readDurablePage(room, id, Number(payload?.beforeSeq) || null, 200)
  return { events, hasMore }
}

// Two bridges, ONE room code (the real shape: Max's two Macs both serving ABROOM).
// `mac-a` holds the terminal — live session + the archive on ITS disk. `mac-b` has the
// same room, no session for that id, and no archive file. Both hear the same broadcast.
const TERM = 'term-owned-by-a'
const asMacA = (fn) => { process.env.TP_PAIR_ROOT = TMP; try { return fn() } finally { process.env.TP_PAIR_ROOT = TMP } }
const asMacB = (fn) => { process.env.TP_PAIR_ROOT = TMP_B; try { return fn() } finally { process.env.TP_PAIR_ROOT = TMP } }

asMacA(() => appendDurableEvents(ROOM, TERM, [ev(1, 'live'), ev(2, 'live'), ev(3, 'live'), ev(4, 'live')]))

const bridgeA = { name: 'mac-a', sessions: new Map([[TERM, {}]]), room: ROOM }
const bridgeB = { name: 'mac-b', sessions: new Map(), room: ROOM }

const req = { term: TERM, beforeSeq: 3, to: 'client-1' }   // untargeted: no payload.host

// RED — pre-fix, the FOREIGN bridge replies too, and its reply is the empty page that
// kills the pill. Whoever's broadcast lands first wins; mac-b's is a lie.
const redA = asMacA(() => legacyHandler({ payload: req, ...bridgeA }))
const redB = asMacB(() => legacyHandler({ payload: req, ...bridgeB }))
ok(redA && redA.events.length === 2, 'B1-RED-a  pre-fix: the OWNING bridge answers with the real page')
ok(redB !== null && redB.events.length === 0 && redB.hasMore === false,
   'B1-RED-b  pre-fix: the FOREIGN bridge also answers — {events:[],hasMore:false} → pill dies')

// GREEN — post-fix, only the owner speaks. The foreign bridge is silent (null = no bcast).
const grnA = asMacA(() => fixedHandler({ payload: req, ...bridgeA }))
const grnB = asMacB(() => fixedHandler({ payload: req, ...bridgeB }))
ok(grnA && grnA.events.length === 2 && grnA.events.map(e => e.seq).join() === '1,2',
   'B1-GREEN-a post-fix: the OWNING bridge still answers with the real page')
ok(grnB === null, 'B1-GREEN-b post-fix: the FOREIGN bridge stays silent (no lying empty page)')

// The targeting guard, matching the other eight handlers: a TARGETED request is
// honoured only by the named host, even if another bridge somehow holds an archive.
ok(servesHistoryPage({ payloadHost: 'mac-a', bridgeName: 'mac-a', hasSession: true, hasArchive: true }) === true,
   'B1-c  targeted at me + I own it → serve')
ok(servesHistoryPage({ payloadHost: 'mac-a', bridgeName: 'mac-b', hasSession: true, hasArchive: true }) === false,
   'B1-d  targeted at another host → stay silent even though I hold an archive')
ok(servesHistoryPage({ payloadHost: undefined, bridgeName: 'mac-b', hasSession: false, hasArchive: false }) === false,
   'B1-e  untargeted + I hold nothing → stay silent')

// Regression guards — the two shapes that MUST still get an answer, or the pill spins forever.
ok(servesHistoryPage({ payloadHost: undefined, bridgeName: 'mac-a', hasSession: true, hasArchive: false }) === true,
   'B1-f  a fresh lane with no archive yet still gets its (empty, terminating) page')
ok(servesHistoryPage({ payloadHost: undefined, bridgeName: 'mac-a', hasSession: false, hasArchive: true }) === true,
   'B1-g  a CLOSED lane still on screen is served from its archive')

/* ═══════════════════════════════════════════════════════════════════════════
   BUG 2 — /clear seq collision splices two eras into one history page
   ═══════════════════════════════════════════════════════════════════════════ */

/* A · PRE-FIX readDurablePage, verbatim from origin/main 8eafe5be
   (session-store.mjs:137-154). Reads the file with no notion of an epoch. */
function legacyReadDurablePage(all, beforeSeq, limit = 200) {
  let bound = all.length
  if (beforeSeq != null) {
    const i = all.findIndex((e) => e && e.seq != null && e.seq >= beforeSeq)
    if (i >= 0) bound = i
  }
  const start = Math.max(0, bound - limit)
  return { events: all.slice(start, bound), hasMore: start > 0 }
}

// A LEGACY archive, exactly as it sits on disk right now for anyone who has ever
// typed /clear: five events, a /clear (no marker line — clear is bridge chrome and
// never reaches pushLog), then three more starting back at seq 1.
const CLEARED = 'term-cleared'
const preClear = [ev(1, 'old'), ev(2, 'old'), ev(3, 'old'), ev(4, 'old'), ev(5, 'old')]
const postClear = [ev(1, 'new'), ev(2, 'new'), ev(3, 'new')]
appendDurableEvents(ROOM, CLEARED, [...preClear, ...postClear])
const onDisk = [...preClear, ...postClear]

// RED 1 — the tail read. The client reloads and pages back: pre-fix it gets EIGHT
// events, five of which are a conversation the user explicitly cleared.
const redTail = legacyReadDurablePage(onDisk, null, 100)
ok(redTail.events.length === 8 && redTail.events.some(e => e.era === 'old'),
   'B2-RED-a  pre-fix: a tail page splices the cleared era in (8 events, both eras)')

// RED 2 — the anchored read. "Give me what's before seq 3" (the current era's seq 3)
// anchors on the PRE-clear seq 3 and returns pre-clear events 1,2.
const redPage = legacyReadDurablePage(onDisk, 3, 5)
ok(redPage.events.length === 2 && redPage.events.every(e => e.era === 'old'),
   'B2-RED-b  pre-fix: beforeSeq=3 anchors in the WRONG era → returns pre-clear events')

// GREEN — the real module. Only the current epoch is pageable.
const grnTail = readDurablePage(ROOM, CLEARED, null, 100)
ok(grnTail.events.length === 3 && grnTail.events.every(e => e.era === 'new') && grnTail.hasMore === false,
   'B2-GREEN-a post-fix: a tail page returns ONLY the current epoch (3 events, hasMore false)')

const grnPage = readDurablePage(ROOM, CLEARED, 3, 5)
ok(grnPage.events.map(e => `${e.era}${e.seq}`).join() === 'new1,new2',
   'B2-GREEN-b post-fix: beforeSeq=3 anchors in the CURRENT era → new1,new2')
ok(grnPage.hasMore === false, 'B2-GREEN-c post-fix: hasMore false at the epoch floor (no forever-pill)')

// Termination — asking below the epoch floor returns an empty page that CLEARS the
// gap rather than looping or dredging up the cleared era.
const below = readDurablePage(ROOM, CLEARED, 1, 5)
ok(below.events.length === 0 && below.hasMore === false,
   'B2-GREEN-d post-fix: beforeSeq at the epoch floor → empty, terminating page')

// The archive floor follows the epoch too, or trimmedBeforeSeq aims its phantom-pill
// guard at a seq from a conversation that no longer exists.
ok(readDurableOldestSeq(ROOM, CLEARED) === 1, 'B2-GREEN-e oldestSeq = the CURRENT epoch floor')

/* ── Legacy-archive compatibility: the shapes that must NOT be mistaken for a reset ── */

// L1 — a monotonic-but-non-contiguous archive (an evicted-start lane, seq 830+, and
// NO_SEQ_KINDS gaps). A jump UP is not a reset. Must read as one epoch.
const HIGH = 'term-highfloor'
appendDurableEvents(ROOM, HIGH, [ev(830, 'a'), ev(831, 'a'), ev(900, 'a')])
const high = readDurablePage(ROOM, HIGH, null, 100)
ok(high.events.length === 3 && readDurableOldestSeq(ROOM, HIGH) === 830,
   'L1  monotonic gaps are NOT an epoch boundary (evicted-start lane still fully pageable)')

// L2 — three eras (a room that's been cleared twice). Newest wins; no crash, no splice.
const TWICE = 'term-cleared-twice'
appendDurableEvents(ROOM, TWICE, [ev(1, 'e1'), ev(2, 'e1'), ev(1, 'e2'), ev(2, 'e2'), ev(3, 'e2'), ev(1, 'e3'), ev(2, 'e3')])
const twice = readDurablePage(ROOM, TWICE, null, 100)
ok(twice.events.length === 2 && twice.events.every(e => e.era === 'e3'),
   'L2  a twice-cleared archive reads only the NEWEST epoch')
ok(readDurableOldestSeq(ROOM, TWICE) === 1, 'L2b oldestSeq of a twice-cleared archive is the newest epoch floor')

// L3 — an equal seq (a duplicate line from a torn append) counts as a boundary, not a
// crash. The pathological shape must degrade to "newest era", never throw.
const DUP = 'term-dup'
appendDurableEvents(ROOM, DUP, [ev(1, 'x'), ev(2, 'x'), ev(2, 'y'), ev(3, 'y')])
const dup = readDurablePage(ROOM, DUP, null, 100)
ok(dup.events.length === 2 && dup.events.every(e => e.era === 'y'), 'L3  a duplicate seq is treated as a boundary, never a throw')

// L4 — a torn / corrupt line does not take the file down (pre-existing contract, kept).
const TORN = 'term-torn'
appendDurableEvents(ROOM, TORN, [ev(1, 'z'), ev(2, 'z')])
fs.appendFileSync(path.join(TMP, ROOM, `${TORN}.events.jsonl`), '{"kind":"you","seq":3,\n')
const torn = readDurablePage(ROOM, TORN, null, 100)
ok(torn.events.length === 2, 'L4  a torn trailing line is skipped, never throws')

// L5 — a clean single-era archive is untouched by any of this (the common case).
const CLEAN = 'term-clean'
appendDurableEvents(ROOM, CLEAN, Array.from({ length: 10 }, (_, i) => ev(i + 1, 'c')))
const clean = readDurablePage(ROOM, CLEAN, 6, 3)
ok(clean.events.map(e => e.seq).join() === '3,4,5' && clean.hasMore === true,
   'L5  a never-cleared archive pages exactly as before (no behavior change)')

// L6 — a missing archive still reads empty, never throws.
ok(readDurablePage(ROOM, 'no-such-term', null, 10).events.length === 0, 'L6  a missing archive reads empty')
ok(hasDurableArchive(ROOM, 'no-such-term') === false && hasDurableArchive(ROOM, CLEAN) === true,
   'L6b hasDurableArchive distinguishes held from foreign terminals')

try { fs.rmSync(TMP, { recursive: true, force: true }); fs.rmSync(TMP_B, { recursive: true, force: true }) } catch { /* noop */ }
console.log(failures ? `\n${failures} FAILED` : '\nall passed')
process.exit(failures ? 1 : 0)
