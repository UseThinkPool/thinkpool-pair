/* ─────────────────────────────────────────────────────────────
   test-presence.mjs — contract checks for the throttled presence
   track() (presence.mjs). Run: node bridge/test-presence.mjs

   Guards the invariant that fixes the ClientPresenceRateLimitReached
   spiral: a reconnect storm must coalesce to ≤1 track() per window.
     P1  leading edge — the first call fires immediately
     P2  a burst inside the window collapses to ONE trailing fire,
         carrying the LATEST payload
     P3  after the window, the next call leads again (immediate)
     P4  a track() that throws never breaks the caller
   ───────────────────────────────────────────────────────────── */
import { makeThrottledTrack } from './presence.mjs'

let failures = 0
const ok = (cond, label) => { console.log(`${cond ? '✓' : '✗'} ${label}`); if (!cond) failures++ }
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
// Mock RealtimeChannel: records every track() payload.
const mockChannel = () => { const calls = []; return { calls, track: (p) => calls.push(p) } }

const MIN = 50

await (async () => {
  // P1 + P2 — leading fire, then a burst coalesces to one trailing fire (latest payload).
  { const ch = mockChannel()
    const track = makeThrottledTrack(ch, { minMs: MIN })
    track({ n: 1 })                                  // leading → immediate
    ok(ch.calls.length === 1 && ch.calls[0].n === 1, 'P1 first call fires immediately (leading edge)')
    track({ n: 2 }); track({ n: 3 }); track({ n: 4 }) // burst inside the window
    ok(ch.calls.length === 1, 'P2 burst inside window does NOT fire immediately')
    await wait(MIN + 30)
    ok(ch.calls.length === 2, 'P2 burst collapses to exactly one trailing fire')
    ok(ch.calls[1].n === 4, 'P2 trailing fire carries the LATEST payload')

    // P3 — once a full window has passed since the last FIRE (the trailing one above),
    // the next call leads again (immediate). This is the steady-state path: a 15s tick or
    // a reconnect >window after the last track restores presence with no delay.
    await wait(MIN + 10)
    track({ n: 5 })
    ok(ch.calls.length === 3 && ch.calls[2].n === 5, 'P3 a call a full window after the last fire leads again (immediate)')
  }

  // P4 — a throwing track() must not propagate.
  { const ch = { track: () => { throw new Error('rate limited') } }
    const track = makeThrottledTrack(ch, { minMs: MIN })
    let threw = false
    try { track({ n: 1 }) } catch { threw = true }
    ok(!threw, 'P4 a throwing track() is swallowed (best-effort)')
  }
})()

console.log(failures ? `\nVIOLATED — ${failures} check(s) failed` : '\nHELD — presence track() throttle intact')
process.exit(failures ? 1 : 0)
