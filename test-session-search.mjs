/* Durable full-session search: conversational-only matching, current-epoch
   boundary, cross-terminal ordering, caps, and literal substring semantics. */
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-session-search-'))
process.env.TP_PAIR_ROOT = TMP

const {
  appendDurableEvents,
  readDurablePage,
  searchDurableSessionEventsAsync,
} = await import('./session-store.mjs')

let failures = 0
const ok = (condition, label) => {
  console.log(`${condition ? '✓' : '✗'} ${label}`)
  if (!condition) failures++
}

const ROOM = 'SEARCHROOM'
appendDurableEvents(ROOM, 'alpha', [
  { kind: 'you', seq: 1, cid: 'a1', ts: 100, by: 'Maks', text: 'First needle' },
  { kind: 'assistant', seq: 2, cid: 'a2', ts: 200, blocks: [{ type: 'text', text: 'Agent found the NEEDLE' }] },
  { kind: 'tool_result', seq: 3, cid: 'a3', ts: 300, text: 'needle inside tool output' },
])
appendDurableEvents(ROOM, 'beta', [
  { kind: 'chat', seq: 4, cid: 'b1', ts: 150, by: 'Conrad', text: 'A needle from chat' },
  { kind: 'you', seq: 1, cid: 'b2', ts: 400, by: 'Maks', text: 'after clear needle' },
])

const terminals = [
  { term: 'alpha', termName: 'API' },
  { term: 'beta', termName: 'Tests' },
]
const found = await searchDurableSessionEventsAsync(ROOM, terminals, 'needle')

ok(found.results.map((result) => result.cid).join() === 'a1,a2,b2', 'S1 matches message text across terminals in timestamp order')
ok(!found.results.some((result) => result.cid === 'a3'), 'S2 excludes tool mechanics')
ok(!found.results.some((result) => result.cid === 'b1'), 'S3 searches only the current epoch after /clear')
ok(found.results.find((result) => result.cid === 'a1')?.termName === 'API', 'S4 keeps terminal identity for room-wide jumps')

const capped = await searchDurableSessionEventsAsync(ROOM, terminals, 'needle', { limit: 2 })
ok(capped.results.length === 2 && capped.truncated === true, 'S5 caps broad searches and reports truncation')

const literal = await searchDurableSessionEventsAsync(ROOM, terminals, '%_')
ok(literal.results.length === 0, 'S6 treats wildcard characters as literal text')

// Fat matching rows must leave room for the Realtime response envelope.
appendDurableEvents(ROOM, 'fat', Array.from({ length: 100 }, (_, i) => ({
  kind: 'you', seq: i + 1, cid: `fat-${i}`, text: `${'漢'.repeat(10000)} needle ${'漢'.repeat(10000)}`,
})))
const fat = await searchDurableSessionEventsAsync(ROOM, [{ term: 'fat' }], 'needle', { deadlineMs: 5000 })
ok(Buffer.byteLength(JSON.stringify(fat)) < 125000 && fat.results.length > 0, 'S6c Unicode result payload stays below transport budget')
ok(fat.results.every(row => row.text.includes('needle') && row.text.length < 1000), 'S6d compact excerpts preserve the matching query')
ok(fat.partial && fat.truncated, 'S6e payload truncation is explicit')

// S6b — make an emoji straddle the 16 KiB reverse-search chunk boundary. The
// match text itself must survive, not merely the JSON parse around it.
let utf8Event
for (let pad = 0; !utf8Event; pad++) {
  const candidate = { kind: 'you', seq: 1, cid: 'utf8', ts: 1, text: `needle 🧪 Příliš žluťoučký${'x'.repeat(pad)}` }
  const encoded = Buffer.from(`${JSON.stringify(candidate)}\n`)
  const emoji = encoded.indexOf(Buffer.from('🧪'))
  const cut = encoded.length - 16 * 1024
  if (emoji < cut && emoji + Buffer.byteLength('🧪') > cut) utf8Event = candidate
}
appendDurableEvents(ROOM, 'utf8', [utf8Event])
const utf8 = await searchDurableSessionEventsAsync(ROOM, [{ term: 'utf8', termName: 'UTF-8' }], 'needle')
ok(utf8.results.length === 1 && utf8.results[0].text.startsWith('needle 🧪 Příliš žluťoučký') && !utf8.results[0].text.includes('�'), 'S6b preserves UTF-8 when a search chunk splits a multi-byte character')

// S7: a 50k / ~53 MiB archive with its sidecar missing is the production-shaped
// restart fallback. Search must scan only its declared budget and yield to the
// event loop, not synchronously allocate the JSONL as the pre-fix code did.
const LARGE = 'large-fallback'
const LARGE_EVENTS = 50_000
const LARGE_TEXT = `needle ${'x'.repeat(1024)}`
for (let start = 0; start < LARGE_EVENTS; start += 500) {
  appendDurableEvents(ROOM, LARGE, Array.from({ length: 500 }, (_, i) => ({
    kind: 'you', seq: start + i + 1, cid: `large-${start + i + 1}`, ts: start + i + 1, text: LARGE_TEXT,
  })))
}
const largeLog = path.join(TMP, ROOM, `${LARGE}.events.jsonl`)
fs.rmSync(path.join(TMP, ROOM, `${LARGE}.events.index.json`), { force: true })
let eventLoopYielded = false
const marker = setImmediate(() => { eventLoopYielded = true })
const bounded = await searchDurableSessionEventsAsync(ROOM, [{ term: LARGE, termName: 'Large' }], 'needle')
clearImmediate(marker)
const largeBytes = fs.statSync(largeLog).size
ok(largeBytes > 53_000_000 && bounded.results.length > 0 && bounded.results.length <= 200 && bounded.truncated === true && bounded.partial === true,
  'S7a 50k fallback search reports truthful partial capped results')
ok(bounded.bytesRead <= 8 * 1024 * 1024 && bounded.eventsRead <= 50_000,
  'S7b fallback search stops once the response is full')
ok(eventLoopYielded, 'S7c fallback search yields to the event loop between archive chunks')

// S8: the first message of a long terminal, behind more tool output than the old
// 100 ms / 8 MB allowed, and in a room where another terminal holds a giant record.
const tool = (seq) => ({ kind: 'tool_result', toolUseId: `t${seq}`, content: [{ type: 'text', text: `output ${'y'.repeat(8000)}` }], ts: seq, cid: `tool-${seq}`, seq })
appendDurableEvents(ROOM, 'giant', [{ kind: 'you', seq: 1, cid: 'giant-1', ts: 1, text: 'keel before the giant' }, { ...tool(2), content: 'z'.repeat(300 * 1024) }, tool(3)])
appendDurableEvents(ROOM, 'deep', [{ kind: 'you', seq: 1, cid: 'deep-1', ts: 1, text: 'lay the keel first' }])
for (let start = 2; start < 3000; start += 500) appendDurableEvents(ROOM, 'deep', Array.from({ length: 500 }, (_, i) => tool(start + i)))
const deep = await searchDurableSessionEventsAsync(ROOM, [{ term: 'giant' }, { term: 'deep' }], 'keel')
ok(deep.bytesRead > 20_000_000 && deep.results.some((result) => result.cid === 'deep-1'), 'S8a finds the first message of a long terminal')
ok(deep.results.length === 2, 'S8b one oversized record does not end the search')
const quoted = { kind: 'assistant', blocks: [{ type: 'tool_use', id: 'q', input: { text: '"type":"text" keel' } }], cid: 'q1', seq: 1 }
appendDurableEvents(ROOM, 'quoted', [quoted, { kind: 'assistant', blocks: [{ type: 'text', text: 'the keel is done,"seq":9}' }], cid: 'q2', seq: 2 }])
ok((await searchDurableSessionEventsAsync(ROOM, [{ term: 'quoted' }], 'keel')).results.map((result) => result.cid).join() === 'q2', 'S8c skips tool calls, keeps what the agent said')

let asked = 0
const dropped = await searchDurableSessionEventsAsync(ROOM, [{ term: 'deep' }], 'keel', { cancelled: () => ++asked > 2 })
ok(dropped.partial && dropped.bytesRead < 1_000_000, 'S8d a newer query stops the older one early')

// S9: a page asked for by seq must contain the event before it, even when the next
// seek point lies behind records bigger than the page budget.
appendDurableEvents(ROOM, 'wide', [tool(1), { kind: 'you', seq: 2, cid: 'wide-2', ts: 2, text: 'target' }, { ...tool(3), content: 'z'.repeat(3 * 1024 * 1024) }, tool(4), tool(5)])
ok(readDurablePage(ROOM, 'wide', 3).events.some((event) => event.cid === 'wide-2'), 'S9 a page reaches its event past a giant record')

try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* noop */ }
console.log(failures ? `\n${failures} FAILED` : '\nall passed')
process.exit(failures ? 1 : 0)
