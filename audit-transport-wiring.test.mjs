import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { replayChunkRanges, requestedReplayIds } from './replay-transport.mjs'
import { boundEventForBroadcast, firstSeq, maxSeq, trimmedBeforeSeq } from './event-id.mjs'
import os from 'node:os'
import path from 'node:path'
import { uploadRoomFile } from './room-file-delivery.mjs'
const source = fs.readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
function attachmentHandler(context) {
  const start = source.indexOf('async (args) => {', source.indexOf("'attach_file',"))
  const end = source.indexOf('\n      )] : []),', start)
  assert.ok(start > 0 && end > start)
  return vm.runInNewContext('(' + source.slice(start, end).trim().replace(/,$/, '') + ')', context)
}
test('actual attachment handler uses the runtime fallback workspace and preserves explicit lane boundaries', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'thinkpool-attach-handler-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const lane = path.join(root, 'lane')
  fs.mkdirSync(lane)
  fs.writeFileSync(path.join(root, 'report.md'), 'fallback report')
  fs.writeFileSync(path.join(lane, 'report.md'), 'lane report')
  const uploads = [], events = [], broadcasts = []
  let flushes = 0
  const entry = { cwd: null, log: events, flush: () => { flushes++ } }
  const context = {
    entry, room: 'ROOM', id: 'terminal', uploadRoomFile,
    process: { cwd: () => root },
    supabase: { storage: { from: () => ({ upload: async (_path, bytes) => { uploads.push(bytes.toString()); return { error: null } } }) } },
    pushLog: (_entry, event) => events.push(event),
    bcast: (event, payload) => broadcasts.push({ event, payload }),
  }
  const attach = attachmentHandler(context)
  const receipt = (await attach({ path: 'report.md' })).content[0].text
  assert.match(receipt, /^Uploaded report.md; room file event recorded/)
  assert.match(receipt, /Verify that the chip is visible and the file opens on mobile before claiming delivery/)
  assert.deepEqual(uploads, ['fallback report'])
  assert.equal(events[0].files[0].name, 'report.md')
  assert.equal(broadcasts[0].event, 'code-event')
  assert.equal(flushes, 1)
  assert.match((await attach({ path: 'report.md' })).content[0].text, /^Existing upload/)
  assert.equal(uploads.length, 1)
  entry.cwd = lane
  await attach({ path: 'report.md' })
  assert.deepEqual(uploads, ['fallback report', 'lane report'])
  await assert.rejects(() => attach({ path: '../report.md' }), /inside this terminal workspace/)
  entry.cwd = path.join(root, 'missing-workspace')
  await assert.rejects(() => attach({ path: 'report.md' }), /ENOENT/)
  assert.equal(uploads.length, 2)
})
function replayHarness(sessions, terms = new Map()) {
  const context = vm.createContext({ sessions, terms, missedClearTerms: new Map(), Buffer, replayChunkRanges, requestedReplayIds, boundEventForBroadcast, firstSeq, maxSeq, trimmedBeforeSeq })
  vm.runInContext(source.slice(source.indexOf('function *replayFrames'), source.indexOf('// Per-room terminal display names')), context)
  return context.replayFrames({ to: 'test', requestId: 'proof' })
}
test('actual replay generator sends multibyte text and PTY within pump wire bounds', () => {
  const s = { seq: {}, log: Array.from({ length: 12 }, (_, seq) => ({ seq: seq + 1, kind: 'assistant', text: '漢'.repeat(49000) })) }
  const frames = [...replayHarness(new Map([['t', s]]), new Map([['pty', { scrollback: '🧪'.repeat(100000) }]]))]
  assert.ok(frames.length > 1)
  assert.ok(frames.every(frame => Buffer.byteLength(JSON.stringify(frame)) <= 256 * 1024))
  assert.equal(frames.filter(f => f.event === 'code-replay').flatMap(f => f.payload.events).length, 12)
})
test('actual lazy replay holds stable ranges and stops at a clear epoch', () => {
  const s = { seq: {}, log: Array.from({ length: 6 }, (_, seq) => ({ seq: seq + 1, kind: 'assistant', text: 'x'.repeat(70000) })) }
  const frames = replayHarness(new Map([['t', s]]))
  assert.deepEqual(Array.from(frames.next().value.payload.events, e => e.seq), [1, 2])
  s.log.splice(0, 2)
  assert.deepEqual(Array.from(frames.next().value.payload.events, e => e.seq), [3, 4])
  s.log = []; s.seq = {}
  assert.equal(frames.next().done, true)
})
function handler(event, context) {
  const start = source.indexOf(`.on('broadcast', { event: '${event}' }`)
  const end = source.indexOf("\n  .on('broadcast'", start + 1)
  const chain = { on: (_kind, _filter, fn) => fn }
  return vm.runInNewContext('chain' + source.slice(start, end), { chain, ...context })
}
test('actual history handler preserves partial empty page instead of closing history', () => {
  const replies = []
  const handle = handler('history-page-request', { sessions: new Map([['t', {}]]), room: 'r', name: 'host', safeTerminalId: () => true, servesHistoryPage: () => true, hasDurableArchive: () => true, readDurablePage: () => ({ events: [], hasMore: true, partial: true }), bcast: (event, payload) => replies.push({ event, payload }) })
  handle({ payload: { term: 't', requestId: 'proof' } })
  assert.equal(replies[0].payload.hasMore, true)
  assert.equal(replies[0].payload.partial, true)
})
test('actual search handler awaits async archive reads and caps concurrent scans', async () => {
  let release
  const held = new Promise(resolve => { release = resolve })
  const replies = []
  let scans = 0
  const handle = handler('session-search-request', { name: 'host', room: 'r', termNames: {}, activeSessionSearches: 0, latestSessionSearch: new Map(), roomVisibleSessions: () => new Map([['t', {}]]), searchDurableSessionEventsAsync: async () => { scans++; await held; return { results: [], truncated: true, partial: true, bytesRead: 500 } }, bcast: (_event, payload) => replies.push(payload) })
  const request = { payload: { query: 'needle', requestId: 'proof' } }
  const pending = [handle(request), handle(request), handle(request)]
  assert.equal(scans, 2)
  assert.equal(replies[0].reason, 'busy')
  release(); await Promise.all(pending)
  assert.equal(replies.length, 3)
  assert.equal(replies[1].bytesRead, 500)
  await handle(request)
  assert.equal(scans, 3)
})

test('a newer query from the same person cancels the older one, never the other person\'s', async () => {
  const replies = []
  const running = []
  const handle = handler('session-search-request', { name: 'host', room: 'r', termNames: {}, activeSessionSearches: 0, latestSessionSearch: new Map(), roomVisibleSessions: () => new Map([['t', {}]]), searchDurableSessionEventsAsync: (_room, _terms, query, { cancelled }) => new Promise((resolve) => running.push({ query, cancelled, done: () => resolve({ results: [], truncated: false }) })), bcast: (_event, payload) => replies.push(payload.requestId) })
  const ask = (to, requestId) => handle({ payload: { to, requestId, query: requestId } })
  const first = ask('Maks', 'ne')
  const other = ask('Ben', 'ben')
  assert.deepEqual(running.map((search) => search.cancelled()), [false, false])
  const busy = ask('Maks', 'needle')
  assert.deepEqual(running.map((search) => search.cancelled()), [true, false])
  running.forEach((search) => search.done())
  await Promise.all([first, other, busy])
  assert.deepEqual(replies, ['needle', 'ben'])
})
