// Reproduce-then-fix probe for the /compact abort (room 1TV7B59A, 2026-07-09 20:00).
//
// Loads a claude-session module BY PATH so the same script can drive the SHIPPED bridge
// (0.7.180, no compaction exemption) and the PATCHED worktree, under identical conditions.
// Seeds a large context, then runs a manual /compact while the stall watchdog is tightened
// to a 90s force-stop (its floor: FORCE_STOP_MS = max(STALL_MS*3, env)). A compaction of a
// ~150k-token transcript is silent for longer than that, so the pre-fix watchdog fires
// 'retry' → qAc.abort() → "AbortError: Compaction canceled." and NO compaction happens.
//
//   TP_SESSION_MOD=<path to claude-session.mjs> node bridge/probe-compact-stall.mjs
const MOD = process.env.TP_SESSION_MOD
if (!MOD) { console.error('set TP_SESSION_MOD'); process.exit(2) }
const { startClaudeSession } = await import(MOD)

const t0 = Date.now()
const el = () => `${String(((Date.now() - t0) / 1000).toFixed(1)).padStart(6)}s`
let waiter = null
const seen = { compaction: 0, stallError: 0, abortText: 0, aborted: 0, results: 0, banner: 0 }

const session = startClaudeSession({
  cwd: process.cwd(), model: 'claude-haiku-4-5', suggest: false,
  onEvent: (evt) => {
    const k = evt.kind
    if (k === 'compaction') { seen.compaction++; seen.compactAt = Date.now(); console.log(`${el()}  ✅ compaction  trigger=${evt.trigger} preTokens=${evt.preTokens}`) }
    if (k === 'stalled') { seen.banner++; console.log(`${el()}  ⚠  stalled banner — ${evt.message}`) }
    if (k === 'error') {
      if (/stalled|aborting the hung call/i.test(String(evt.message))) { seen.stallError++; console.log(`${el()}  ❌ WATCHDOG: ${evt.message}`) }
      else console.log(`${el()}  ✖  error: ${String(evt.message).slice(0, 110)}`)
    }
    if (k === 'note') console.log(`${el()}  ·  note: ${evt.text}`)
    if (k === 'assistant') {
      const txt = (evt.blocks || []).filter(b => b.type === 'text').map(b => b.text).join(' ').trim()
      if (/AbortError|Compaction canceled/i.test(txt)) { seen.abortText++; console.log(`${el()}  ❌ TRANSCRIPT: ${JSON.stringify(txt.slice(0, 80))}`) }
      else if (txt) console.log(`${el()}  ·  assistant: ${JSON.stringify(txt.slice(0, 70))}`)
    }
    if (k === 'usage' && evt.ctx) console.log(`${el()}  ·  ctx ${evt.ctx.pct}% (${evt.ctx.used} tok)`)
    if (k === 'result') { seen.results++; if (evt.subtype === 'aborted') seen.aborted++; console.log(`${el()}  ·  result:${evt.subtype}`) }
    if ((k === 'result' || k === 'error') && waiter) { const w = waiter; waiter = null; w() }
  },
  requestPermission: async () => 'allow',
})

const send = (text, label, ms = 1_200_000) => new Promise((res) => {
  console.log(`\n──── ${label}`)
  const to = setTimeout(() => { if (waiter) { waiter = null; console.log(`${el()}  ⏱ probe timeout`); res() } }, ms)
  waiter = () => { clearTimeout(to); setTimeout(res, 2500) }   // tail so post-result usage/ctx lands
  session.sendTurn(text)
})

// Seed a big transcript: four of the repo's largest files (~836KB → ~150k tokens on haiku).
await send('Read bridge/bridge.mjs in full. Reply with only the word DONE.', 'seed 1 — bridge.mjs (238KB)')
await send('Read src/pages/code/room.jsx in full. Reply with only the word DONE.', 'seed 2 — room.jsx (243KB)')
await send('Read src/pages/code/pane.jsx in full. Reply with only the word DONE.', 'seed 3 — pane.jsx (186KB)')
await send('Read src/pages/code/structured.jsx in full. Reply with only the word DONE.', 'seed 4 — structured.jsx (166KB)')

console.log(`\n════ context seeded — now the manual /compact (stall banner = 30s, force-stop = 90s) ════`)
const silenceFrom = Date.now()
await send('/compact', 'MANUAL /compact')
// Silence Δ = how long the compaction ran with ZERO emitted events. The banner threshold is
// STALL_MS (30s here, 90s in prod); the abort threshold is 3× that. A run where Δ < STALL_MS
// never exercises the watchdog at all and proves nothing either way — say so out loud.
const delta = (seen.compactAt || Date.now()) - silenceFrom
const STALL = Math.max(30000, parseInt(process.env.TP_STALL_MS, 10) || 90000)
console.log(`\n   compaction silence Δ = ${(delta / 1000).toFixed(1)}s   (banner threshold ${STALL / 1000}s)`)
if (delta < STALL) console.log(`   ⚠ INCONCLUSIVE — the compaction finished before the watchdog could act. Re-run.`)

// The watchdog must stand down COMPLETELY while compacting: no banner (the "still retrying"
// copy is a lie), no abort. `stalled` is the observable that's reachable at any context size —
// it fires at STALL_MS, while the abort needs 3×STALL_MS of silence (FORCE_STOP_MS's floor).
// The abort itself is pinned by the unit test at the exact live 305s (test-turn-stall-watchdog,
// block CP); this proves the `compacting` flag is really wired into the LIVE watchdog.
const verdict = seen.compaction > 0 && seen.banner === 0 && seen.stallError === 0 && seen.abortText === 0
console.log(`\n════ VERDICT: ${verdict ? '✅ COMPACTION UNDISTURBED' : '❌ WATCHDOG INTERFERED'} ════`)
console.log(`   compaction milestones  : ${seen.compaction}   (want ≥1)`)
console.log(`   "stalled" banners      : ${seen.banner}   (want 0 — the watchdog must stand down)`)
console.log(`   watchdog abort+retry   : ${seen.stallError}   (want 0)`)
console.log(`   "Compaction canceled"  : ${seen.abortText}   (want 0)`)
console.log(`   aborted results        : ${seen.aborted}   (want 0)`)
console.log(`   module                 : ${MOD}`)
session.end(); process.exit(verdict ? 0 : 1)
