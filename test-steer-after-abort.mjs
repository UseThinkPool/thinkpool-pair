// Repro for the "prefired steer while Claude is thinking → Stop → message injects
// but agent never runs it" bug (Maks 2026-06-26). The web flushes a queued steer the
// instant the abort boundary lands, so on the bridge `code-turn` (the flushed steer)
// races `code-abort` — sendTurn() pushes new input into the SDK input stream while
// q.interrupt() is still settling. This test reproduces that exact ordering against the
// pinned agent-SDK and asserts the SECOND turn actually produces output.
//
// SCENARIO A (race): abort() is fired WITHOUT await, then sendTurn(B) immediately —
//   mirrors two independent realtime broadcast handlers landing back-to-back.
// SCENARIO B (serialized): await abort() fully, THEN sendTurn(B) — the proposed fix.
//
// Pass = turn B produces an assistant block containing the sentinel + a terminal result.
// Run: TP_MCP_STRICT=1 node test-steer-after-abort.mjs   (needs local Claude auth)
import { startClaudeSession } from './claude-session.mjs'
import { readFileSync } from 'node:fs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const SENTINEL = 'BANANA7'
const MODE = process.argv[2] === 'serial' ? 'serial' : 'race'

const events = []
const assistantText = () =>
  events.filter(e => e.kind === 'assistant')
    .flatMap(e => (e.blocks || []).filter(b => b?.type === 'text').map(b => b.text))
    .join('\n')

const s = startClaudeSession({
  cwd: '/tmp',
  onEvent: (e) => { events.push({ t: Date.now(), kind: e.kind, blocks: e.blocks, subtype: e.subtype, sessionId: e.sessionId, recovered: e.recovered, local: e.local }) },
  requestPermission: async () => ({ behavior: 'deny' }),
})

console.log('SDK:', JSON.parse(readFileSync('./node_modules/@anthropic-ai/claude-agent-sdk/package.json', 'utf8')).version)
console.log('mode:', MODE)

// Turn A — long, so it's firmly mid-generation when we Stop.
s.sendTurn('Write a richly detailed 3000-word essay on the history of the Roman Empire, from founding to fall. Do not use tools. Write continuously.')
await sleep(10000)
console.log(`turnActive before abort: ${s.turnActive}`)

const markA = events.length
// Turn B — the "prefired steer". Trivial, self-terminating, unmistakable output.
const B = `Ignore the previous task. Reply with exactly the single word ${SENTINEL} and nothing else. Do not use tools.`

if (MODE === 'serial') {
  await s.abort()          // fix: fully settle the interrupt first
  s.sendTurn(B)
} else {
  s.abort()                // BUG repro: do NOT await — fire the steer into the race
  s.sendTurn(B)
}

// Give turn B ample room to run.
await sleep(30000)

const after = events.slice(markA)
const ranB = assistantText().includes(SENTINEL)
const abortedResults = after.filter(e => e.kind === 'result' && e.subtype === 'aborted').length
const leakedErrorResults = after.filter(e => e.kind === 'result' && e.subtype === 'error_during_execution').length
const successResults = after.filter(e => e.kind === 'result' && e.subtype === 'success').length

console.log('\n-- events after Stop --')
for (const e of after) console.log(`  +${((e.t - after[0].t) / 1000).toFixed(1)}s  ${e.kind}${e.kind === 'result' ? ` [subtype=${e.subtype}]` : ''}`)
console.log('\n-- verdict --')
console.log(`aborted boundaries      : ${abortedResults}  (want exactly 1)`)
console.log(`leaked error results    : ${leakedErrorResults}  (want 0)`)
console.log(`success results (turn B): ${successResults}  (want ≥1)`)
console.log(`turn B produced output  : ${ranB}`)
const pass = ranB && abortedResults === 1 && leakedErrorResults === 0 && successResults >= 1
console.log(pass ? `\nPASS: one clean abort boundary; flushed steer ran (saw ${SENTINEL})` : `\nFAIL: see counts above`)

try { s.end() } catch { /* noop */ }
await sleep(500)
process.exit(pass ? 0 : 1)
