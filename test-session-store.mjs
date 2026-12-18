/* test-session-store.mjs — prove named terminals survive prune, and pruned/closed
   sessions archive (recoverable) instead of unlink (destroyed).
   Run: TP_PAIR_ROOT is set per-test to an OS tempdir — NEVER touches the real store.
   Run: node bridge/test-session-store.mjs   (exit 0 = green) */
import { mkdtempSync, rmSync, readdirSync, existsSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { SPAWN } from './cross-terminal.mjs'
import {
  LIVE_SESSION_MAX, appendDurableEvents, deleteSession, flushSession, loadAll, loadArchived,
  loadNames, saveNames, savePtyId, setAtomicCommitHookForTest,
} from './session-store.mjs'

let pass = 0, fail = 0
const ok = (name, got, want) => {
  if (got === want) pass++
  else { fail++; console.error(`✗ ${name}: got ${got}, want ${want}`) }
}
const freshRoot = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tp-pair-test-'))
  process.env.TP_PAIR_ROOT = root
  return root
}
const Room = 'TESTROOM'
const SUPPORTED_LIVE_LANES = SPAWN.machineMax
const jsonCount = () => { try { return readdirSync(path.join(process.env.TP_PAIR_ROOT, Room)).filter(f => f.endsWith('.json')).length } catch { return 0 } }
const archiveCount = () => { try { return readdirSync(path.join(process.env.TP_PAIR_ROOT, Room, '.archive')).length } catch { return 0 } }
const storeUrl = new URL('./session-store.mjs', import.meta.url).href
const freshStore = (root, expression) => spawnSync(process.execPath, ['--input-type=module', '--eval', `import * as store from ${JSON.stringify(storeUrl)}; process.stdout.write(JSON.stringify(${expression}))`], {
  env: { ...process.env, TP_PAIR_ROOT: root }, encoding: 'utf8',
})
const freshIds = (root) => {
  const child = freshStore(root, `store.loadAll(${JSON.stringify(Room)}).map((rec) => rec.id).sort()`)
  return { child, ids: child.status === 0 ? JSON.parse(child.stdout || '[]') : [] }
}

// ── 0. Restart snapshots are bounded while the durable archive remains complete. ──
{
  const root = freshRoot()
  const giant = 'x'.repeat(900_000)
  const oversizedLog = Array.from({ length: 40 }, (_, index) => ({
    kind: 'tool_result', seq: index + 1, cid: `large-${index}`, content: giant,
  }))
  flushSession(Room, 'bounded-lane', { id: 'bounded-lane', log: oversizedLog })
  appendDurableEvents(Room, 'bounded-lane', [{ kind: 'tool_result', seq: 1, cid: 'large', content: giant }])
  const snapshot = readFileSync(path.join(root, Room, 'bounded-lane.json'), 'utf8')
  const archive = readFileSync(path.join(root, Room, 'bounded-lane.events.jsonl'), 'utf8')
  const saved = JSON.parse(snapshot)
  ok('bounded snapshot: total rolling log stays under the restart budget', snapshot.length < 2_150_000, true)
  ok('bounded snapshot: newest event survives total-log trimming', saved.log.at(-1)?.seq, 40)
  ok('durable archive: complete payload remains available', archive.includes(giant), true)
  rmSync(root, { recursive: true, force: true })
}

// ── 1. Closed/history snapshots beyond the live admission cap are archived. ──
{
  const root = freshRoot()
  ok('live retention matches the bridge admission cap', LIVE_SESSION_MAX, SUPPORTED_LIVE_LANES)
  for (let i = 0; i < SUPPORTED_LIVE_LANES + 2; i++) flushSession(Room, `unnamed-${i}`, { id: `unnamed-${i}`, log: [{ kind: 'you', text: String(i) }] })
  ok(`unnamed: live count capped at supported capacity=${SUPPORTED_LIVE_LANES}`, jsonCount(), SUPPORTED_LIVE_LANES)
  ok('unnamed: 2 overflow archived (not destroyed)', archiveCount(), 2)
  rmSync(root, { recursive: true, force: true })
}

// ── 2. NAMED sessions are IMMUNE to prune — never archived, even past KEEP ──
{
  const root = freshRoot()
  // names map keyed by the ACTUAL session ids (immunity is an id→name lookup)
  const ids = Array.from({ length: 12 }, (_, i) => `named-${i}`)
  const namesMap = {}; ids.forEach((id) => { namesMap[id] = `Project ${id}` })
  saveNames(Room, namesMap)   // must exist BEFORE flushes — prune reads it at write-time
  ids.forEach((id) => flushSession(Room, id, { id, log: [] }))
  ok('named: all 12 survive prune (immune)', jsonCount(), 12)
  ok('named: nothing archived', archiveCount(), 0)
  rmSync(root, { recursive: true, force: true })
}

// ── 2b. Closed snapshots are readable through the bounded archive API. ──
{
  const root = freshRoot()
  flushSession(Room, 'closed-searchable', { id: 'closed-searchable', log: [{ kind: 'assistant', text: 'bounded prior decision' }] })
  deleteSession(Room, 'closed-searchable')
  const archived = loadArchived(Room)
  ok('archive search: closed session is returned', archived[0]?.id, 'closed-searchable')
  ok('archive search: bounded transcript survives', archived[0]?.log?.[0]?.text, 'bounded prior decision')
  rmSync(root, { recursive: true, force: true })
}

// ── 3. Mixed: named immune, unnamed archived past KEEP, in one room ──
{
  const root = freshRoot()
  saveNames(Room, { 'named-keep': 'Survivor' })
  // Supported capacity + 2 unnamed + 1 named: overflow archives, named stays.
  for (let i = 0; i < SUPPORTED_LIVE_LANES + 2; i++) flushSession(Room, `unnamed-${i}`, { id: `unnamed-${i}`, log: [] })
  flushSession(Room, 'named-keep', { id: 'named-keep', log: [] })
  ok(`mixed: ${SUPPORTED_LIVE_LANES} unnamed + 1 named live`, jsonCount(), SUPPORTED_LIVE_LANES + 1)
  ok('mixed: 2 unnamed archived', archiveCount(), 2)
  ok('mixed: named-keep still live', existsSync(path.join(process.env.TP_PAIR_ROOT, Room, 'named-keep.json')), true)
  rmSync(root, { recursive: true, force: true })
}

// ── 7. Every admitted still-open structured lane survives a fresh process. ──
{
  const root = freshRoot()
  const ids = Array.from({ length: SUPPORTED_LIVE_LANES }, (_, i) => `live-${i}`)
  ids.forEach((id, i) => flushSession(Room, id, {
    id, log: [{ kind: 'you', text: id }], runtime: 'codex', model: `model-${i}`,
    provider: i % 2 ? 'provider-a' : null, openedAt: i,
  }))
  const before = freshIds(root)
  ok('live-cap: fresh process exits cleanly', before.child.status, 0)
  ok('live-cap: fresh process restores every admitted id', JSON.stringify(before.ids), JSON.stringify(ids.slice().sort()))
  deleteSession(Room, 'live-5')
  const after = freshIds(root)
  ok('live-cap: close then fresh process exits cleanly', after.child.status, 0)
  ok('live-cap: explicit close alone is absent after restart', JSON.stringify(after.ids), JSON.stringify(ids.filter((id) => id !== 'live-5').sort()))
  rmSync(root, { recursive: true, force: true })
}

// ── 8. A crash-equivalent before rename leaves the previous complete record. ──
{
  const root = freshRoot()
  flushSession(Room, 'atomic-lane', { id: 'atomic-lane', log: [], revision: 'old' })
  const errors = []
  const priorError = console.error
  console.error = (...args) => errors.push(args.join(' '))
  setAtomicCommitHookForTest(({ file }) => { if (file.endsWith('atomic-lane.json')) throw new Error('injected before rename') })
  ok('atomic snapshot: failed commit is surfaced to caller', flushSession(Room, 'atomic-lane', { id: 'atomic-lane', log: [], revision: 'new' }), false)
  setAtomicCommitHookForTest(null)
  console.error = priorError
  const child = freshStore(root, `store.loadAll(${JSON.stringify(Room)}).map((rec) => rec.revision)`)
  ok('atomic snapshot: fresh process exits cleanly', child.status, 0)
  ok('atomic snapshot: fresh process sees prior complete record', child.stdout, JSON.stringify(['old']))
  ok('atomic snapshot: failed commit was observable', errors.some((line) => line.includes('injected before rename')), true)
  rmSync(root, { recursive: true, force: true })
}

// ── 9. Names and PTY metadata share the same old-or-new atomic path. ──
{
  const root = freshRoot()
  saveNames(Room, { lane: 'old name' }); savePtyId(Room, 'old-pty')
  setAtomicCommitHookForTest(() => { throw new Error('metadata rename fault') })
  ok('atomic metadata: names failure is surfaced', saveNames(Room, { lane: 'new name' }), false)
  ok('atomic metadata: PTY failure is surfaced', savePtyId(Room, 'new-pty'), false)
  setAtomicCommitHookForTest(null)
  const child = freshStore(root, `{ names: store.loadNames(${JSON.stringify(Room)}), pty: store.loadPtyId(${JSON.stringify(Room)}) }`)
  ok('atomic metadata: fresh process exits cleanly', child.status, 0)
  ok('atomic metadata: prior names remain complete', child.stdout, JSON.stringify({ names: { lane: 'old name' }, pty: 'old-pty' }))
  rmSync(root, { recursive: true, force: true })
}

// ── 10. Legacy torn finals remain recoverable through JSONL and are not silent. ──
{
  const root = freshRoot()
  appendDurableEvents(Room, 'torn', [{ kind: 'you', text: 'durable', seq: 1 }])
  writeFileSync(path.join(root, Room, 'torn.json'), '{"id":"torn","log":[')
  const child = freshStore(root, `{ ids: store.loadAll(${JSON.stringify(Room)}).map((rec) => rec.id), events: store.readDurablePage(${JSON.stringify(Room)}, 'torn', null).events }`)
  ok('torn final: fresh process exits cleanly', child.status, 0)
  const result = JSON.parse(child.stdout || '{}')
  ok('torn final: invalid snapshot is not restored as live', JSON.stringify(result.ids), JSON.stringify([]))
  ok('torn final: durable JSONL remains readable', result.events?.[0]?.text, 'durable')
  ok('torn final: invalid snapshot emits deterministic diagnostic', child.stderr.includes('parse session snapshot'), true)
  rmSync(root, { recursive: true, force: true })
}

// ── 4. deleteSession archives (recoverable) AND loadAll doesn't resurrect ──
{
  const root = freshRoot()
  flushSession(Room, 'doomed', { id: 'doomed', log: [] })
  ok('before close: 1 live', jsonCount(), 1)
  deleteSession(Room, 'doomed')
  ok('after close: 0 live (not resurrected)', jsonCount(), 0)
  ok('after close: 1 archived (recoverable)', archiveCount(), 1)
  ok('after close: loadAll empty (no resurrection)', loadAll(Room).length, 0)
  rmSync(root, { recursive: true, force: true })
}

// ── 5. saveNames + loadNames round-trip (the immunity source) ──
{
  const root = freshRoot()
  saveNames(Room, { a: 'One', b: 'Two' })
  const got = loadNames(Room)
  ok('names round-trip', JSON.stringify(got), JSON.stringify({ a: 'One', b: 'Two' }))
  rmSync(root, { recursive: true, force: true })
}

// ── 6. provider round-trips through the session store (slice 2: per-lane switch) ──
// A switched lane persists its CURRENT provider so a bridge restart restores it on the
// new endpoint, not the original. Locks the contract: save → flush → loadAll preserves
// provider; null (the default Anthropic path) round-trips too.
{
  const root = freshRoot()
  flushSession(Room, 'lane-a', { id: 'lane-a', log: [], provider: 'zai-glm-52' })
  flushSession(Room, 'lane-b', { id: 'lane-b', log: [], provider: null })
  const all = loadAll(Room)
  const a = all.find((r) => r.id === 'lane-a')
  const b = all.find((r) => r.id === 'lane-b')
  ok('custom provider round-trips', a?.provider, 'zai-glm-52')
  ok('null (default path) round-trips', b?.provider, null)
  // Re-flip lane-a to a different provider + confirm the store keeps the LATEST choice.
  flushSession(Room, 'lane-a', { id: 'lane-a', log: [], provider: 'glm-45' })
  ok('provider update overwrites (latest wins)', loadAll(Room).find((r) => r.id === 'lane-a')?.provider, 'glm-45')
  rmSync(root, { recursive: true, force: true })
}

console.log(`session-store: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
