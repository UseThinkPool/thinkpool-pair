// Live interrupt verification — proves q.interrupt() actually halts a turn on the
// pinned agent-SDK, and that abort() emits a terminal `result` (so a stopped turn
// is COMPLETE and resume won't auto-continue it — the 2026-06-22 storm guard).
// Signal: abort->result LATENCY. Interrupt working => result lands seconds after
// abort. Interrupt NOT working => result only arrives when the whole turn finishes.
// Run: TP_MCP_STRICT=1 node test-interrupt.mjs   (needs local Claude auth)
import { startClaudeSession } from './claude-session.mjs'
import { readFileSync } from 'node:fs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const t0 = Date.now()
const rel = (t) => `${((t - t0) / 1000).toFixed(1)}s`
const events = []
const s = startClaudeSession({
  cwd: '/tmp',
  onEvent: (e) => { events.push({ t: Date.now(), kind: e.kind }) },
  requestPermission: async () => ({ behavior: 'deny' }),
})

console.log('SDK:', JSON.parse(readFileSync('./node_modules/@anthropic-ai/claude-agent-sdk/package.json', 'utf8')).version)
s.sendTurn('Write a richly detailed 3000-word essay on the history of the Roman Empire, from founding to fall. Do not use tools. Write continuously.')

// Let the turn get firmly underway (long single message => still generating at 12s).
await sleep(12000)
const activeAtAbort = s.turnActive
const abortAt = Date.now()
console.log(`\n[${rel(abortAt)}] turnActive=${activeAtAbort} -> calling abort()`)
await s.abort()

await sleep(8000)
const resultEvt = events.find((e) => e.kind === 'result' && e.t >= abortAt - 200)
const latency = resultEvt ? (resultEvt.t - abortAt) : null
const lateEvents = events.filter((e) => e.t > abortAt + 1500 && e.kind !== 'result').length

console.log('\n-- event timeline --')
for (const e of events) console.log(`  ${rel(e.t)}  ${e.kind}`)
console.log('\n-- verdict --')
console.log(`turn active when aborted : ${activeAtAbort}`)
console.log(`abort -> result latency  : ${latency == null ? 'NO RESULT' : latency + 'ms'}`)
console.log(`non-result events >1.5s after abort: ${lateEvents}`)
const pass = activeAtAbort === true && latency != null && latency < 3000 && lateEvents === 0
console.log(pass ? '\nPASS: q.interrupt() halted the live turn; terminal result emitted' : '\nFAIL/INCONCLUSIVE: see timeline')
try { s.end() } catch {}
await sleep(500)
process.exit(pass ? 0 : 1)
