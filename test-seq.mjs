/* ─────────────────────────────────────────────────────────────
   test-seq.mjs — guards the C1 (RT-2) seq counter on the bridge.
   Run: node bridge/test-seq.mjs

   Every structured event gets a per-term monotonic, CONTIGUOUS `seq`
   so the web room can replay-from-cursor + dedup by "drop ≤ seqHi"
   (supersedes the cid-union hack). The load-bearing property for
   Slice 3's between-turns restart: after a bridge restart the counter
   must RESUME above the highest seq in the restored log — otherwise
   fresh events reuse old seqs and the client drops them as dups.
     S1  next() is monotonic + contiguous from the floor
     S2  maxSeq() reads the highest seq in a log (0 when none)
     S3  a counter seeded from a restored log resumes ABOVE its max
     S4  bumpTo() only ever raises the floor (never rewinds)
     S5  END-TO-END: restart → resume keeps seqs strictly increasing
   ───────────────────────────────────────────────────────────── */
import { makeSeqCounter, maxSeq, seqable, NO_SEQ_KINDS, capReplayEvents, REPLAY_BYTE_BUDGET, chunkReplayEvents, REPLAY_MAX_CHUNKS, boundEventForBroadcast, PER_EVENT_CAP, inlineImageBlocks, ImageEventQueue, SCREENSHOT_OMITTED, uploadCodeImage, trimmedBeforeSeq, firstSeq } from './event-id.mjs'

let failures = 0
const ok = (cond, label) => { console.log(`${cond ? '✓' : '✗'} ${label}`); if (!cond) failures++ }

// S1 — monotonic + contiguous from a zero floor
const c = makeSeqCounter(0)
ok(c.next() === 1 && c.next() === 2 && c.next() === 3, 'S1 next() → 1,2,3 contiguous')
ok(c.current() === 3, 'S1 current() reflects the last issued seq')

// S2 — maxSeq over a log
ok(maxSeq([]) === 0, 'S2a maxSeq([]) === 0')
ok(maxSeq([{ seq: 1 }, { seq: 9 }, { seq: 4 }]) === 9, 'S2b maxSeq picks the highest')
ok(maxSeq([{ kind: 'you' }, { seq: 2 }]) === 2, 'S2c maxSeq ignores events without a seq')

// S3 — resume above a restored log's max (the restart property)
const restored = [{ seq: 40 }, { seq: 41 }, { seq: 42 }]
const c2 = makeSeqCounter(maxSeq(restored))
ok(c2.next() === 43, 'S3 a counter seeded from a restored log resumes ABOVE its max')

// S4 — bumpTo only raises
const c3 = makeSeqCounter(10)
c3.bumpTo(5)                                  // lower → ignored
ok(c3.next() === 11, 'S4a bumpTo(lower) does not rewind')
c3.bumpTo(100)                                // higher → adopted
ok(c3.next() === 101, 'S4b bumpTo(higher) raises the floor')

// S5 — end-to-end: stamp a run, "restart", keep stamping; seqs strictly increase
const log = []
const stamp = (cnt, n) => { for (let i = 0; i < n; i++) log.push({ kind: 'assistant', seq: cnt.next() }) }
const run1 = makeSeqCounter(maxSeq(log)); stamp(run1, 5)        // first boot: seq 1..5
const afterRestart = makeSeqCounter(maxSeq(log)); stamp(afterRestart, 5)  // restart: resumes 6..10
const seqs = log.map(e => e.seq)
const strictlyUp = seqs.every((v, i) => i === 0 || v > seqs[i - 1])
ok(strictlyUp, 'S5 seqs stay strictly increasing across a restart')
ok(seqs.length === new Set(seqs).size, 'S5 no seq is reused across the restart')

// S6 — the server/client invariant: replay-chrome kinds the bridge logs must NOT
// get a seq (else the client's transcript cursor gets a hole → false gap → resync
// storm). Models pushLog over a stream with chrome interspersed.
ok(NO_SEQ_KINDS.has('system') && NO_SEQ_KINDS.has('thinking_tokens') && NO_SEQ_KINDS.has('effort'),
  'S6a system/thinking_tokens/effort are seq-less (mirror REPLAY_CHROME)')
ok(seqable({ kind: 'assistant' }) && seqable({ kind: 'result' }) && seqable({ kind: 'you' }) && seqable({ kind: 'tool_result' }),
  'S6b transcript kinds are seqable')
ok(!seqable({ kind: 'system' }) && !seqable({ kind: 'thinking_tokens' }) && !seqable({ kind: 'effort' }),
  'S6c chrome kinds are not seqable')

const cnt = makeSeqCounter(0)
const pushLog = (log, evt) => { if (seqable(evt)) evt.seq = cnt.next(); log.push(evt); return evt }
const log2 = []
// interspersed: a chrome event between transcript events must not break contiguity
;['system', 'assistant', 'thinking_tokens', 'tool_result', 'effort', 'result'].forEach(kind => pushLog(log2, { kind }))
const transcriptSeqs = log2.filter(e => seqable(e)).map(e => e.seq)
ok(JSON.stringify(transcriptSeqs) === JSON.stringify([1, 2, 3]),
  'S6d the transcript subset gets CONTIGUOUS seqs 1,2,3 despite interspersed chrome')
ok(log2.filter(e => !seqable(e)).every(e => e.seq === undefined),
  'S6e chrome events carry no seq')
// S6f — the FULL invariant (2026-07-02): every REPLAY_CHROME kind the bridge LOGS must be
// seq-less. models/queue-add/queue-cancel/propose-done/update-available were MISSING → each
// consumed a seq + set the durable archive floor while the client dropped it, leaving the
// client's oldest rendered seq above the floor → a phantom "load earlier" pill on a fresh
// lane (models fires on every session init). Keep in sync with code-constants.js REPLAY_CHROME
// (minus mode/usage/clear/compact/stalled, which are bridge-chrome and never logged).
ok(['models', 'queue-add', 'queue-cancel', 'propose-done', 'update-available'].every(k => NO_SEQ_KINDS.has(k) && !seqable({ kind: k })),
  'S6f bridge-logged web-chrome kinds (models/queue-*/propose-done/update-available) are seq-less')

// S7 — capReplayEvents: the frame-size cap that fixes the 2026-06-26 reload-freeze.
// A full multi-MB log replay is dropped by Realtime; cap to the most recent events
// that fit a byte budget. classifyReplay accepts the seq eviction-jump, so seqHi still
// reaches current.
ok(JSON.stringify(capReplayEvents([])) === '[]', 'S7a empty list passes through')
const small = Array.from({ length: 10 }, (_, i) => ({ kind: 'assistant', seq: i + 1, text: 'x' }))
ok(capReplayEvents(small).length === 10, 'S7b a small log is returned whole')
// big log: each event ~2KB → 200 events ~400KB, well over the 150KB budget
const big = Array.from({ length: 200 }, (_, i) => ({ kind: 'assistant', seq: i + 1, text: 'y'.repeat(2000) }))
const capped = capReplayEvents(big)
ok(capped.length < big.length, 'S7c an oversized log is truncated')
ok(JSON.stringify(capped).length <= REPLAY_BYTE_BUDGET, 'S7d the capped payload fits the budget')
ok(capped[capped.length - 1].seq === 200, 'S7e the NEWEST event is kept (seqHi reaches current)')
ok(capped.every((e, i) => i === 0 || e.seq === capped[i - 1].seq + 1), 'S7f the kept tail stays contiguous')
// a single event larger than the whole budget is still kept (so seqHi can advance)
const huge = [{ kind: 'assistant', seq: 1, text: 'z'.repeat(REPLAY_BYTE_BUDGET * 2) }]
ok(capReplayEvents(huge).length === 1, 'S7g a lone oversized event is still returned')

// S8 — chunkReplayEvents (A): split the replay tail into ORDERED, under-budget frames so
// nothing in the recent window is lost (capReplayEvents truncates; this doesn't).
ok(JSON.stringify(chunkReplayEvents([])) === '[]', 'S8a empty list → no chunks')
const tiny = Array.from({ length: 5 }, (_, i) => ({ kind: 'assistant', seq: i + 1, text: 'x' }))
const tinyChunks = chunkReplayEvents(tiny)
ok(tinyChunks.length === 1 && tinyChunks[0].length === 5, 'S8b a small tail → a single chunk')
// big tail: 60 events × ~3KB ≈ 180KB → needs ≥2 chunks at the 150KB budget
const bigTail = Array.from({ length: 60 }, (_, i) => ({ kind: 'assistant', seq: i + 1, text: 'y'.repeat(3000) }))
const chunks = chunkReplayEvents(bigTail)
ok(chunks.length >= 2, 'S8c an oversized tail splits into multiple chunks')
ok(chunks.every(c => JSON.stringify(c).length <= REPLAY_BYTE_BUDGET), 'S8d every chunk fits the byte budget')
ok(chunks.length <= REPLAY_MAX_CHUNKS, 'S8e never exceeds REPLAY_MAX_CHUNKS frames')
// flatten in arrival order → must be contiguous and ASCENDING (oldest-first across + within chunks)
const flat = chunks.flat()
ok(flat.every((e, i) => i === 0 || e.seq === flat[i - 1].seq + 1), 'S8f chunks concatenate contiguous + ascending')
ok(flat[flat.length - 1].seq === 60, 'S8g the NEWEST event is in the last chunk (seqHi reaches current)')
// a tail far larger than maxChunks*budget keeps only the most-recent maxChunks frames
const hugeTail = Array.from({ length: 1000 }, (_, i) => ({ kind: 'assistant', seq: i + 1, text: 'z'.repeat(3000) }))
const hugeChunks = chunkReplayEvents(hugeTail)
ok(hugeChunks.length === REPLAY_MAX_CHUNKS, 'S8h a huge tail is bounded to REPLAY_MAX_CHUNKS')
ok(hugeChunks.flat().some(e => e.seq === 1000), 'S8i the bounded set keeps the most-recent events')

// S9 — boundEventForBroadcast: no single event may overflow a frame (the inline-image
// tool_result case the contract caught). Preserves identity + turn structure.
const smallEvt = { kind: 'assistant', seq: 1, cid: 'c1', text: 'hi' }
ok(boundEventForBroadcast(smallEvt) === smallEvt, 'S9a a small event is returned unchanged (no clone)')
// a tool_result with a 592KB inline image block
const imgEvt = { kind: 'tool_result', seq: 2, cid: 'c2', ts: 9, toolUseId: 'tu1', content: [{ type: 'text', text: 'ok' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(592000) } }] }
const bounded = boundEventForBroadcast(imgEvt)
ok(JSON.stringify(bounded).length <= PER_EVENT_CAP, 'S9b an inline-image event is bounded under the per-event cap')
ok(bounded.kind === 'tool_result' && bounded.seq === 2 && bounded.cid === 'c2' && bounded.toolUseId === 'tu1', 'S9c identity (kind/seq/cid/toolUseId) preserved')
ok(Array.isArray(bounded.content) && bounded.content.every(b => b.type === 'text'), 'S9d the image block became a render-safe text placeholder')
ok(JSON.stringify(imgEvt).length > PER_EVENT_CAP, 'S9e the ORIGINAL event is not mutated (clone-on-bound)')
// a giant single string field
const bigStr = { kind: 'tool_result', seq: 3, cid: 'c3', content: 'x'.repeat(300000) }
ok(JSON.stringify(boundEventForBroadcast(bigStr)).length <= PER_EVENT_CAP, 'S9f a giant string content is truncated under cap')

// S10 — inlineImageBlocks: lift agent screenshots OUT of a tool_result before it's
// logged/broadcast (base64 → Storage path). The bridge intercept (deferImageEvent)
// keys off this; if it stops detecting an image block the base64 rides the frame
// again and gets stripped to a placeholder (the 2026-06-26 bug regresses).
const shot = { kind: 'tool_result', cid: 's1', content: [
  { type: 'text', text: 'took a screenshot' },
  { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
] }
const lifted = inlineImageBlocks(shot)
ok(lifted.length === 1 && lifted[0].idx === 1 && lifted[0].b64 === 'AAAA' && lifted[0].mediaType === 'image/png',
   'S10a detects a base64 image block (idx + bytes + mediaType)')
ok(inlineImageBlocks({ kind: 'assistant', content: [{ type: 'image', source: { type: 'base64', data: 'x' } }] }).length === 0,
   'S10b only tool_result events are scanned (assistant ignored)')
ok(inlineImageBlocks({ kind: 'tool_result', content: 'plain string output' }).length === 0,
   'S10c a string-content tool_result has no image blocks')
ok(inlineImageBlocks({ kind: 'tool_result', content: [{ type: 'image', path: 'code/X/agent-images/t/c-0.png' }] }).length === 0,
   'S10d an already-lifted { type:image, path } block is NOT re-lifted (no source.data)')
// the lifted shape, once swapped in, must serialize tiny — the whole point
const swapped = { ...shot, content: shot.content.map((b, i) => i === lifted[0].idx ? { type: 'image', path: 'code/X/agent-images/t/s1-1.png', mediaType: 'image/png' } : b) }
ok(JSON.stringify(swapped).length < 200, 'S10e the swapped URL-ref event serializes tiny (fits any frame)')

// S10f–j — the live lift queue has one ordered emission boundary, a hard upload
// deadline, and count/encoded-byte reservations. These use injected fetch/uploader
// promises, so no network or live room is involved.
const shotEvent = (cid, b64) => ({ kind: 'tool_result', cid, content: [
  { type: 'text', text: `shot ${cid}` },
  { type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64 } },
] })

{
  const emitted = []
  const queue = new ImageEventQueue({
    maxPending: 2,
    maxBytes: 16,
    upload: (evt, image, activeUploads) => uploadCodeImage({
      webBase: 'https://example.invalid', room: 'TEST', term: 't1', cid: evt.cid,
      image, activeUploads, timeoutMs: 15,
      // Deliberately ignores AbortSignal and never settles. Promise.race must still
      // release the ordered queue at the deadline.
      fetchImpl: () => new Promise(() => {}),
    }),
  })
  const image = shotEvent('timeout', 'AAAA')
  queue.enqueue(image, inlineImageBlocks(image), (evt) => emitted.push(evt))
  queue.enqueue({ kind: 'result', cid: 'done' }, [], (evt) => emitted.push(evt))
  const started = Date.now()
  // Production's deadline is unref'd so it cannot keep a bridge process alive by
  // itself. This focused test has no socket/session handles, so keep its process up
  // just long enough to observe that deadline.
  const harnessGuard = setTimeout(() => {}, 500)
  await queue.idle()
  clearTimeout(harnessGuard)
  const elapsed = Date.now() - started
  ok(elapsed < 500, 'S10f never-resolving fetch degrades within the configured deadline')
  ok(emitted.map((evt) => evt.kind).join(',') === 'tool_result,result' && emitted[0].content[1].text === SCREENSHOT_OMITTED,
    'S10g timeout fallback preserves tool_result → result order and delivers the tail')
  const stats = queue.stats()
  ok(stats.pendingCount === 0 && stats.pendingBytes === 0 && stats.activeUploads === 0 && stats.queuedEvents === 0,
    'S10h timeout releases image reservations, upload handles, and queued events')
}

{
  const emitted = []
  const queue = new ImageEventQueue({
    upload: (evt, image, activeUploads) => uploadCodeImage({
      webBase: 'https://example.invalid', room: 'TEST', term: 't1', cid: evt.cid,
      image, activeUploads, timeoutMs: 500,
      fetchImpl: async () => ({ ok: false, status: 503 }),
    }),
  })
  const image = shotEvent('error', 'AAAA')
  queue.enqueue(image, inlineImageBlocks(image), (evt) => emitted.push(evt))
  await queue.idle()
  const stats = queue.stats()
  ok(emitted[0]?.content?.[1]?.text === SCREENSHOT_OMITTED && stats.pendingCount === 0 &&
      stats.pendingBytes === 0 && stats.activeUploads === 0 && stats.queuedEvents === 0,
    'S10i upload error degrades and releases image reservations, deadline, and queued event')
}

{
  let releaseFirst
  const firstUpload = new Promise((resolve) => { releaseFirst = resolve })
  const emitted = []
  const queue = new ImageEventQueue({
    maxPending: 1,
    maxBytes: 4,
    upload: () => firstUpload,
  })
  const first = shotEvent('first', 'AAAA')
  const overload = shotEvent('overload', 'BBBB')
  queue.enqueue(first, inlineImageBlocks(first), (evt) => emitted.push(evt))
  queue.enqueue(overload, inlineImageBlocks(overload), (evt) => emitted.push(evt))
  queue.enqueue({ kind: 'result', cid: 'after-overload' }, [], (evt) => emitted.push(evt))
  const during = queue.stats()
  ok(during.pendingCount === 1 && during.pendingBytes === 4 && during.peakPendingCount <= 1 && during.peakPendingBytes <= 4 &&
      overload.content[1].text === SCREENSHOT_OMITTED && !JSON.stringify(overload).includes('BBBB'),
    'S10j over-budget image drops raw base64 before queueing and never exceeds count/byte caps')
  releaseFirst('code/TEST/agent-images/t1/first-1.png')
  await queue.idle()
  ok(emitted.map((evt) => evt.kind).join(',') === 'tool_result,tool_result,result' &&
      queue.stats().pendingCount === 0 && queue.stats().pendingBytes === 0,
    'S10k overload fallback and later text tail stay ordered; counters return to zero')
}

{
  let releaseUpload
  const successfulUpload = new Promise((resolve) => { releaseUpload = resolve })
  const emitted = []
  const seq = makeSeqCounter(0)
  const queue = new ImageEventQueue({ upload: () => successfulUpload })
  const image = shotEvent('success', 'AAAA')
  const emit = (evt) => { evt.seq = seq.next(); emitted.push(evt) }
  queue.enqueue(image, inlineImageBlocks(image), emit)
  queue.enqueue({ kind: 'result', cid: 'success-result' }, [], emit)
  releaseUpload('code/TEST/agent-images/t1/success-1.png')
  await queue.idle()
  ok(emitted.map((evt) => `${evt.kind}:${evt.seq}`).join(',') === 'tool_result:1,result:2' && emitted[0].content[1].path,
    'S10l successful upload preserves tool_result → result with contiguous sequence assignment')
}

{
  const emitted = []
  const queue = new ImageEventQueue({
    upload: (evt, image, activeUploads) => uploadCodeImage({
      webBase: 'https://example.invalid', room: 'TEST', term: 't1', cid: evt.cid,
      image, activeUploads, timeoutMs: 60_000,
      fetchImpl: () => new Promise(() => {}),
    }),
  })
  const image = shotEvent('close', 'AAAA')
  queue.enqueue(image, inlineImageBlocks(image), (evt) => emitted.push(evt))
  queue.enqueue({ kind: 'result', cid: 'close-result' }, [], (evt) => emitted.push(evt))
  await new Promise((resolve) => setImmediate(resolve)) // enter uploadCodeImage and arm its deadline
  ok(queue.stats().activeUploads === 1, 'S10m close fixture has one live upload deadline before teardown')
  queue.close()
  const stats = queue.stats()
  ok(stats.pendingCount === 0 && stats.pendingBytes === 0 && stats.activeUploads === 0 && stats.queuedEvents === 0 &&
      emitted.map((evt) => evt.kind).join(',') === 'tool_result,result',
    'S10n shutdown/respawn close flushes ordered fallbacks and retains no counters/timers')
}

// ── S11 — C-RG1/C-RG4: the bridge stamps what it trimmed ────────────────────────────
// chunkReplayEvents keeps only the newest REPLAY_MAX_CHUNKS; on a fat lane the oldest
// chunks are DROPPED. Until 0.7.186 that hole rode out unannounced and the client, whose
// "load earlier" gate only sees a LEADING gap, could never fetch the stretch back.
// trimmedBeforeSeq(sentFrom, cursor, archiveOldestSeq) → the lowest seq we actually sent,
// when recoverable events were withheld below it; null when nothing was withheld.
ok(firstSeq([]) === null, 'S11a firstSeq of an empty list is null')
ok(firstSeq([{ kind: 'system' }, { kind: 'assistant', seq: 7 }]) === 7,
   'S11b firstSeq skips seq-less chrome and finds the first transcript seq')

// C-RG1 — a real trim IS stamped.
ok(trimmedBeforeSeq(900, 50, 1) === 900,
   'S11c a reconnect at cursor 50 served from seq 900 stamps trimmedBefore=900')
ok(trimmedBeforeSeq(900, 0, 1) === 900,
   'S11d a fresh joiner served from seq 900 (archive floor 1) is stamped')

// C-RG4 — the phantom-pill guards. A stamp here would offer a button that fetches nothing.
ok(trimmedBeforeSeq(51, 50, 1) === null,
   'S11e a contiguous tail (cursor 50 → seq 51) is NOT stamped')
ok(trimmedBeforeSeq(1, 0, 1) === null,
   'S11f a fresh lane from the very first event is NOT stamped')
ok(trimmedBeforeSeq(57, 0, 57) === null,
   'S11g a fresh lane whose first turn lands at seq 57 (per-SESSION counter) is NOT stamped — the 2026-07-02 phantom pill')
ok(trimmedBeforeSeq(800, 50, 800) === null,
   'S11h nothing recoverable below the archive floor → no stamp (the button could not fetch it)')
ok(trimmedBeforeSeq(900, 50, 800) === 900,
   'S11i but events that ARE in the archive (800..899) are stamped')
ok(trimmedBeforeSeq(null, 50, 1) === null, 'S11j an empty replay stamps nothing')

// C-RG1 END-TO-END over the REAL chunker: a log too fat for REPLAY_MAX_CHUNKS gets trimmed,
// and the stamp names exactly the lowest seq that survived.
const fat = Array.from({ length: 400 }, (_, i) => ({ kind: 'assistant', seq: i + 1, cid: `c${i + 1}`, text: 'z'.repeat(8000) }))
const fatChunks = chunkReplayEvents(fat)
ok(fatChunks.length === REPLAY_MAX_CHUNKS, 'S11k an oversized log saturates the chunk cap')
const sentLo = firstSeq(fatChunks[0])
ok(sentLo > 1, 'S11l …and the OLDEST events were dropped (this is the silent hole)')
ok(trimmedBeforeSeq(sentLo, 0, 1) === sentLo,
   'S11m the stamp names the lowest surviving seq, so the client can page the rest back')
// the survivors are still contiguous among themselves — only the head was cut
const survived = fatChunks.flat()
ok(survived.every((e, i) => i === 0 || e.seq === survived[i - 1].seq + 1), 'S11n the surviving window is contiguous')
ok(survived[survived.length - 1].seq === 400, 'S11o the NEWEST event survives (seqHi reaches current)')

console.log(failures ? `\n${failures} FAILED` : '\nall passed')
process.exit(failures ? 1 : 0)
