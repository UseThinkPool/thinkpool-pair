/* ─────────────────────────────────────────────────────────────
   test-structured-cid.mjs — guards the fix for the 2026-06-19
   duplicate-message bug. Run: node bridge/test-structured-cid.mjs

   Invariant: every structured event is stamped with a stable `cid`
   before it's logged + broadcast, so the web room's replay-union
   (which dedupes ONLY by cid) collapses the live copy and any
   reconnect-replay copy instead of rendering both.
     C1  stampEvent assigns a cid when missing
     C2  stampEvent is idempotent — never overwrites an existing cid
     C3  stampEvent stamps ts when missing, preserves an existing ts
     C4  distinct events get distinct cids
     C5  END-TO-END: a stamped event that arrives live AND in a replay
         dedupes to ONE in the room's cid-union; an UNSTAMPED event
         (the old behavior) duplicates — proving the fix is load-bearing.
   ───────────────────────────────────────────────────────────── */
import { stampEvent } from './event-id.mjs'

let failures = 0
const ok = (cond, label) => { console.log(`${cond ? '✓' : '✗'} ${label}`); if (!cond) failures++ }

// C1 — assigns when missing
const e1 = stampEvent({ kind: 'assistant', blocks: [{ type: 'text', text: 'hi' }] })
ok(typeof e1.cid === 'string' && e1.cid.length > 0, 'C1 assigns a cid when missing')

// C2 — idempotent: an existing cid (e.g. a client-set chat cid) is preserved
const e2 = stampEvent({ kind: 'chat', text: 'hey', cid: 'client-123' })
ok(e2.cid === 'client-123', 'C2 preserves an existing cid')

// C3 — ts: stamps when missing, preserves when present
const e3 = stampEvent({ kind: 'tool_result' })
ok(typeof e3.ts === 'number', 'C3a stamps ts when missing')
const e4 = stampEvent({ kind: 'result', ts: 1717000000000 })
ok(e4.ts === 1717000000000, 'C3b preserves an existing ts')

// C4 — distinct events get distinct cids (no collisions)
const cids = new Set()
for (let i = 0; i < 1000; i++) cids.add(stampEvent({ kind: 'assistant', n: i }).cid)
ok(cids.size === 1000, 'C4 1000 events → 1000 distinct cids')

// C5 — end-to-end against a faithful model of room.jsx's code-replay union.
// (Mirrors the byCid/noCid merge in src/pages/code/room.jsx; kept tiny + local.)
function roomUnion(existing, replayed) {
  const byCid = new Map(), noCid = []
  const push = (ev) => { if (!ev) return; if (ev.cid) { if (!byCid.has(ev.cid)) byCid.set(ev.cid, ev) } else noCid.push(ev) }
  replayed.forEach(push)
  existing.forEach(push)
  return [...byCid.values(), ...noCid]
}
// Stamped (fixed) path: the SAME event object is the live copy AND the replayed
// copy (the bridge logs + broadcasts one object). The union must collapse it.
const stamped = stampEvent({ kind: 'assistant', blocks: [{ type: 'text', text: 'one turn' }] })
ok(roomUnion([stamped], [stamped]).length === 1, 'C5a stamped event dedupes across live+replay → 1')
// Unstamped (old) path: id-less event arrives live AND in replay → duplicates.
const unstamped = { kind: 'assistant', blocks: [{ type: 'text', text: 'one turn' }], ts: 1 }
ok(roomUnion([unstamped], [unstamped]).length === 2, 'C5b unstamped event duplicates (the bug the fix prevents)')

console.log(failures ? `\n${failures} FAILED` : '\nall passed')
process.exit(failures ? 1 : 0)
