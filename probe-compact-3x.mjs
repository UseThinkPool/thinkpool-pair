// Acceptance probe: /compact run 3× consecutively on a long transcript must stay coherent —
// sane ctx stat, no API 400 / transcript corruption, session still usable afterwards, and a
// no-op compact must be legible rather than silent.
//   TP_SESSION_MOD=<path> node bridge/probe-compact-3x.mjs
const { startClaudeSession } = await import(process.env.TP_SESSION_MOD)
const t0 = Date.now()
const el = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`
let waiter = null, round = { compaction: 0, errors: [], assistants: [], ctx: null, result: null }

const session = startClaudeSession({
  cwd: process.cwd(), model: 'claude-haiku-4-5', suggest: false,
  onEvent: (evt) => {
    const k = evt.kind
    if (k === 'compaction') round.compaction++
    if (k === 'error') round.errors.push(String(evt.message).slice(0, 140))
    if (k === 'result') round.result = evt.subtype
    if (k === 'usage' && evt.ctx) round.ctx = evt.ctx
    if (k === 'assistant') {
      const txt = (evt.blocks || []).filter(b => b.type === 'text').map(b => b.text).join(' ').trim()
      if (txt) round.assistants.push(txt.slice(0, 90))
    }
    if ((k === 'result' || k === 'error') && waiter) { const w = waiter; waiter = null; w() }
  },
  requestPermission: async () => 'allow',
})
const send = (text) => new Promise((res) => {
  round = { compaction: 0, errors: [], assistants: [], ctx: round.ctx, result: null }
  const to = setTimeout(() => { if (waiter) { waiter = null; res() } }, 1_200_000)
  waiter = () => { clearTimeout(to); setTimeout(res, 2500) }
  session.sendTurn(text)
})

for (const f of ['bridge/bridge.mjs', 'src/pages/code/room.jsx', 'src/pages/code/pane.jsx']) {
  await send(`Read ${f} in full. Reply with only the word DONE.`)
  console.log(`${el()}  seeded ${f} → ctx ${round.ctx?.pct}% (${round.ctx?.used} tok)`)
}
console.log(`\n──── three consecutive /compact ────`)
const rounds = []
for (let i = 1; i <= 3; i++) {
  const before = round.ctx?.used
  await send('/compact')
  rounds.push({ i, before, after: round.ctx?.used, pct: round.ctx?.pct, compaction: round.compaction, result: round.result, errors: [...round.errors], said: [...round.assistants] })
  const r = rounds[i - 1]
  console.log(`${el()}  #${i}: compaction=${r.compaction} result=${r.result} ctx ${r.before}→${r.after} (${r.pct}%) errors=${r.errors.length}${r.said.length ? ` said=${JSON.stringify(r.said[0])}` : ''}`)
  r.errors.forEach(e => console.log(`        ✖ ${e}`))
}
console.log(`\n──── the lane must still work + still remember ────`)
await send('In one short sentence: name the three files you read at the start of this session.')
console.log(`${el()}  post-compact turn → result=${round.result} errors=${round.errors.length}`)
console.log(`        recall: ${JSON.stringify(round.assistants.join(' ').slice(0, 220))}`)
const recallOk = /bridge\.mjs/i.test(round.assistants.join(' ')) && /room\.jsx/i.test(round.assistants.join(' '))

// Assertions
const fail = []
if (!rounds.some(r => r.compaction > 0)) fail.push('no compaction ever landed')
if (rounds.some(r => r.errors.length)) fail.push('an error surfaced during a compact')
if (rounds.some(r => r.result === 'aborted')) fail.push('a compact was aborted')
if (rounds.some(r => r.errors.some(e => /400|invalid_request/i.test(e)))) fail.push('API 400 (transcript corruption)')
if (rounds.some(r => r.pct == null || r.pct < 0 || r.pct > 100)) fail.push('ctx stat out of range')
if (round.result !== 'success') fail.push('lane unusable after 3 compacts')
if (!recallOk) fail.push('history unreadable — the compacted summary lost the seeded files')
// A no-op compact (rounds 2/3, nothing new to compact) must be LEGIBLE, not silent.
const noops = rounds.filter(r => r.compaction === 0)
console.log(`\n   no-op compacts: ${noops.length}${noops.length ? ` — each surfaced: ${noops.map(r => JSON.stringify(r.said[0] || '(silence)')).join(', ')}` : ''}`)

console.log(`\n════ ${fail.length ? '❌ FAIL: ' + fail.join(' · ') : '✅ PASS — 3× /compact coherent, ctx sane, no 400, history readable, lane alive'} ════`)
session.end(); process.exit(fail.length ? 1 : 0)
