/* ─────────────────────────────────────────────────────────────
   test-transcript-sanitize.mjs — contract checks for the cross-provider
   transcript healer (transcript-sanitize.mjs).
   Run: node bridge/test-transcript-sanitize.mjs

   Guards the invariant behind feedback_bridge_provider_swap_srvtoolu:
   a transcript written under a non-Anthropic provider must replay under
   anthropic without a 400 on server_tool_use id/name.
     S1  a foreign server_tool_use block (bad name) is flipped to tool_use
     S2  a REAL anthropic server tool (web_search) is left untouched
     S3  the block keeps its id (stays paired with its tool_result)
     S4  idempotent — a second pass changes nothing
     S5  clean transcript is a byte-identical no-op
     S6  an unparseable line is left byte-identical (never corrupts)
     S7  missing file fails open (no throw)
     S8  content nested under .message.content is healed too
   ───────────────────────────────────────────────────────────── */
import { sanitizeTranscript, transcriptPath } from './transcript-sanitize.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let failures = 0
const ok = (cond, label) => { console.log(`${cond ? '✓' : '✗'} ${label}`); if (!cond) failures++ }
const tmp = () => path.join(os.tmpdir(), `tp-sanitize-test-${process.pid}-${Math.random().toString(36).slice(2)}.jsonl`)
const writeLines = (f, objs) => fs.writeFileSync(f, objs.map((o) => (typeof o === 'string' ? o : JSON.stringify(o))).join('\n'))
const readLines = (f) => fs.readFileSync(f, 'utf8').split('\n').map((l) => (l ? JSON.parse(l) : l))

// A foreign (GLM/OpenAI) server_tool_use block + its paired result, as Claude
// Code persists them. id is an OpenAI call_, name is a non-Anthropic tool.
const foreignRow = (id, name) => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'server_tool_use', id, name, input: {} }] },
})
const resultRow = (id) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } })

// S1–S3: foreign block flipped, real server tool untouched, id preserved
{ const f = tmp()
  writeLines(f, [
    foreignRow('call_deadbeef01', 'webReader'),
    resultRow('call_deadbeef01'),
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'server_tool_use', id: 'srvtoolu_abc', name: 'web_search', input: { query: 'x' } }] } },
  ])
  const r = sanitizeTranscript(f)
  ok(r.blocks === 1 && r.lines === 1, 'S1 one foreign block flipped')
  const rows = readLines(f)
  ok(rows[0].message.content[0].type === 'tool_use', 'S1 foreign server_tool_use → tool_use')
  ok(rows[2].message.content[0].type === 'server_tool_use', 'S2 real web_search left as server_tool_use')
  ok(rows[0].message.content[0].id === 'call_deadbeef01', 'S3 id preserved (stays paired with tool_result)')
  fs.rmSync(f, { force: true }) }

// S4: idempotent
{ const f = tmp()
  writeLines(f, [foreignRow('call_aa', 'analyze_image'), resultRow('call_aa')])
  sanitizeTranscript(f)
  const after1 = fs.readFileSync(f, 'utf8')
  const r2 = sanitizeTranscript(f)
  ok(r2.blocks === 0 && fs.readFileSync(f, 'utf8') === after1, 'S4 second pass is a no-op')
  fs.rmSync(f, { force: true }) }

// S5: clean transcript is a byte-identical no-op
{ const f = tmp()
  const clean = [
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'call_x', name: 'Bash', input: { command: 'ls' } }] } },
    resultRow('call_x'),
  ]
  writeLines(f, clean)
  const before = fs.readFileSync(f, 'utf8')
  const r = sanitizeTranscript(f)
  ok(r.blocks === 0 && fs.readFileSync(f, 'utf8') === before, 'S5 clean transcript untouched')
  fs.rmSync(f, { force: true }) }

// S6: an unparseable line is preserved byte-identical, valid lines still healed
{ const f = tmp()
  const garbage = '{not valid json at all,,,'
  writeLines(f, [garbage, foreignRow('call_bb', 'webReader')])
  sanitizeTranscript(f)
  const out = fs.readFileSync(f, 'utf8').split('\n')
  ok(out[0] === garbage, 'S6 unparseable line left byte-identical')
  ok(JSON.parse(out[1]).message.content[0].type === 'tool_use', 'S6 valid foreign block still healed')
  fs.rmSync(f, { force: true }) }

// S7: missing file fails open
{ const r = sanitizeTranscript(path.join(os.tmpdir(), `tp-does-not-exist-${process.pid}.jsonl`))
  ok(r.blocks === 0 && r.lines === 0, 'S7 missing file is a silent no-op') }

// S8: content directly under .content (no .message wrapper) is healed too
// resultRow added so the tool_use is paired → Heal 3 stays silent and we can assert
// exactly 1 block from Heal 1 (keeping this test focused on the .content path).
{ const f = tmp()
  writeLines(f, [
    { type: 'assistant', content: [{ type: 'server_tool_use', id: 'call_cc', name: 'analyze_image', input: {} }] },
    resultRow('call_cc'),
  ])
  const r = sanitizeTranscript(f)
  ok(r.blocks === 1 && readLines(f)[0].content[0].type === 'tool_use', 'S8 top-level .content healed')
  fs.rmSync(f, { force: true }) }

// ── SECOND HEAL: stray tool_result inside an assistant message (2026-06-26) ──

// S9: the real corruption — an aborted turn glued tool_use + tool_result + text
// into ONE assistant message. The result + its paired call are dropped; the rest
// (thinking, text, the unrelated Bash call) survive → message becomes valid.
{ const f = tmp()
  writeLines(f, [
    { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'thinking', thinking: 'hmm' },
      { type: 'tool_use', id: 'call_img', name: 'analyze_image', input: {} },
      { type: 'tool_result', tool_use_id: 'call_img', content: 'desc' },
      { type: 'text', text: 'ok next' },
      { type: 'tool_use', id: 'call_bash', name: 'Bash', input: { command: 'ls' } },
    ] } },
    resultRow('call_bash'),
  ])
  const r = sanitizeTranscript(f)
  ok(r.blocks === 2 && r.lines === 1, 'S9 stray result + its paired call both removed (2 blocks)')
  const c = readLines(f)[0].message.content
  ok(!c.some((b) => b.type === 'tool_result'), 'S9 no tool_result left in assistant message')
  ok(!c.some((b) => b.type === 'tool_use' && b.id === 'call_img'), 'S9 orphaned analyze_image call removed')
  ok(c.some((b) => b.type === 'tool_use' && b.id === 'call_bash'), 'S9 unrelated Bash call preserved')
  ok(c.some((b) => b.type === 'text') && c.some((b) => b.type === 'thinking'), 'S9 thinking + text preserved')
  fs.rmSync(f, { force: true }) }

// S10: a legit tool_result in a USER message is never touched (the common case)
{ const f = tmp()
  const clean = [
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'call_x', name: 'Bash', input: {} }] } },
    resultRow('call_x'),
  ]
  writeLines(f, clean)
  const before = fs.readFileSync(f, 'utf8')
  const r = sanitizeTranscript(f)
  ok(r.blocks === 0 && fs.readFileSync(f, 'utf8') === before, 'S10 tool_result in user message left untouched')
  fs.rmSync(f, { force: true }) }

// S11: idempotent — second pass over a healed transcript changes nothing
{ const f = tmp()
  writeLines(f, [{ type: 'assistant', message: { role: 'assistant', content: [
    { type: 'tool_use', id: 'call_a', name: 'analyze_image', input: {} },
    { type: 'tool_result', tool_use_id: 'call_a', content: 'x' },
  ] } }])
  sanitizeTranscript(f)
  const after1 = fs.readFileSync(f, 'utf8')
  const r2 = sanitizeTranscript(f)
  ok(r2.blocks === 0 && fs.readFileSync(f, 'utf8') === after1, 'S11 second pass is a no-op')
  fs.rmSync(f, { force: true }) }

// S12: assistant message that would empty out gets a placeholder (never content-less)
{ const f = tmp()
  writeLines(f, [{ type: 'assistant', message: { role: 'assistant', content: [
    { type: 'tool_use', id: 'call_only', name: 'analyze_image', input: {} },
    { type: 'tool_result', tool_use_id: 'call_only', content: 'x' },
  ] } }])
  sanitizeTranscript(f)
  const c = readLines(f)[0].message.content
  ok(c.length === 1 && c[0].type === 'text', 'S12 emptied assistant message gets a text placeholder')
  fs.rmSync(f, { force: true }) }

// S13: top-level .content (no .message wrapper) assistant heal works too
{ const f = tmp()
  writeLines(f, [{ type: 'assistant', content: [
    { type: 'tool_use', id: 'call_t', name: 'analyze_image', input: {} },
    { type: 'tool_result', tool_use_id: 'call_t', content: 'x' },
    { type: 'text', text: 'keep me' },
  ] }])
  const r = sanitizeTranscript(f)
  const c = readLines(f)[0].content
  ok(r.blocks === 2 && c.length === 1 && c[0].text === 'keep me', 'S13 top-level .content assistant heal')
  fs.rmSync(f, { force: true }) }

// ── THIRD HEAL: dangling tool_use (S4 clean-redispatch, 2026-06-30) ──
// A lane killed mid-tool-call leaves an assistant message with a tool_use
// that has NO matching tool_result. Resume 400s; Heal 3 injects a synthetic
// placeholder tool_result immediately after the offending assistant row.

// S14: a single dangling tool_use → synthetic tool_result user row injected
{ const f = tmp()
  writeLines(f, [
    { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'call_dangling', name: 'Bash', input: { command: 'ls' } },
    ] } },
    // NO matching tool_result row — this is the dangling state after a force-kill
  ])
  const r = sanitizeTranscript(f)
  ok(r.blocks === 1, 'S14 one synthetic tool_result injected (blocks === 1)')
  const out = readLines(f)
  ok(out.length === 2, 'S14 synthetic user row inserted (transcript now has 2 rows)')
  ok(out[1] && out[1].type === 'user', 'S14 injected row is a user message')
  const tr = out[1] && out[1].message && out[1].message.content && out[1].message.content[0]
  ok(tr && tr.type === 'tool_result', 'S14 injected block type is tool_result')
  ok(tr && tr.tool_use_id === 'call_dangling', 'S14 injected tool_use_id matches the dangling call')
  ok(tr && tr.content === '[interrupted]', "S14 injected content is '[interrupted]'")
  ok(tr && tr.is_error === true, 'S14 injected is_error is true')
  fs.rmSync(f, { force: true }) }

// S15: clean transcript where all tool_use already have matching tool_results → untouched
{ const f = tmp()
  const clean = [
    { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'call_paired', name: 'Bash', input: { command: 'ls' } },
    ] } },
    resultRow('call_paired'),
  ]
  writeLines(f, clean)
  const before = fs.readFileSync(f, 'utf8')
  const r = sanitizeTranscript(f)
  ok(r.blocks === 0 && fs.readFileSync(f, 'utf8') === before, 'S15 fully-paired transcript is a no-op')
  fs.rmSync(f, { force: true }) }

// S16: idempotent — running the heal twice on a dangling transcript == once
{ const f = tmp()
  writeLines(f, [
    { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'call_idem', name: 'Bash', input: { command: 'echo hi' } },
    ] } },
  ])
  sanitizeTranscript(f) // first pass: injects synthetic row
  const after1 = fs.readFileSync(f, 'utf8')
  const r2 = sanitizeTranscript(f) // second pass: should be a no-op
  ok(r2.blocks === 0 && fs.readFileSync(f, 'utf8') === after1, 'S16 dangling heal is idempotent (second pass no-op)')
  fs.rmSync(f, { force: true }) }

// ── C9 REGRESSION: cross-heal interaction (Heal 1 creates a dangling tool_use; Heal 3 must see it) ──
// S4's PRIMARY use case: a foreign provider killed mid-tool-call leaves a
// `server_tool_use` with NO tool_result.  The raw string contains `"server_tool_use"` —
// which does NOT include the `"tool_use"` literal (the old fileHasTu gate)
// so Heal 3 was skipped, leaving the now-dangling call unhealed and the room wedged.

// S17: server_tool_use with NO tool_result → Heal 1 flips it AND Heal 3 injects synthetic result
{ const f = tmp()
  const stuId17 = 'call_webR01'
  writeLines(f, [
    { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'server_tool_use', id: stuId17, name: 'webReader', input: { url: 'https://x.com' } },
    ] } },
    // NO tool_result — lane was killed mid-call (the C9 scenario)
  ])
  const r = sanitizeTranscript(f)
  ok(r.blocks === 2, 'S17 both Heal 1 (flip) + Heal 3 (inject) ran — blocks === 2')
  const out17 = readLines(f)
  ok(out17.length === 2, 'S17 synthetic user row inserted (transcript now has 2 rows)')
  ok(out17[0].message.content[0].type === 'tool_use', 'S17 Heal 1 flipped server_tool_use → tool_use')
  ok(out17[1] && out17[1].type === 'user', 'S17 injected row is a user message')
  const tr17 = out17[1] && out17[1].message && out17[1].message.content && out17[1].message.content[0]
  ok(tr17 && tr17.type === 'tool_result', 'S17 injected block type is tool_result')
  ok(tr17 && tr17.tool_use_id === stuId17, 'S17 injected tool_use_id matches the dangling call')
  ok(tr17 && tr17.is_error === true, 'S17 injected is_error is true')
  fs.rmSync(f, { force: true }) }

// S18: server_tool_use WITH a matching tool_result → Heal 1 flips, Heal 3 does NOT
//       inject a spurious synthetic row (id is already paired; no double-injection)
{ const f = tmp()
  const stuId18 = 'call_webR02'
  writeLines(f, [
    { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'server_tool_use', id: stuId18, name: 'webReader', input: { url: 'https://y.com' } },
    ] } },
    resultRow(stuId18), // tool_result is present — id is paired; Heal 3 must not inject
  ])
  const r = sanitizeTranscript(f)
  ok(r.blocks === 1, 'S18 only Heal 1 fired — no spurious Heal 3 injection (blocks === 1)')
  const out18 = readLines(f)
  ok(out18.length === 2, 'S18 no extra row injected — still 2 rows')
  ok(out18[0].message.content[0].type === 'tool_use', 'S18 Heal 1 flipped server_tool_use → tool_use')
  ok(out18[1].message.content[0].type === 'tool_result', 'S18 original tool_result preserved (not replaced by synthetic)')
  fs.rmSync(f, { force: true }) }

// path-derivation sanity
ok(transcriptPath('/Users/max/Projects/thinkpool', 'abc').endsWith('-Users-max-Projects-thinkpool/abc.jsonl'), 'path slug matches Claude Code naming')

console.log(failures ? `\n${failures} FAILED` : '\nall passed')
process.exit(failures ? 1 : 0)
