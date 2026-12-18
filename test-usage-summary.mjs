// bridge/test-usage-summary.mjs — self-check for summarizeUsage (the /usage report's
// pure aggregation). Run: `node bridge/test-usage-summary.mjs`. No creds/network.
import assert from 'node:assert'
import { summarizeUsage, usageReportLine, codexUsageReportLine, prettyModelId } from './event-id.mjs'

// A realistic retained log: two Opus turns + one Sonnet turn, plus non-result noise
// the replay must ignore (assistant lines, a result with no usage, a stray null).
const log = [
  { kind: 'assistant', text: 'hi' },
  { kind: 'result', model: 'claude-opus-4-8', costUsd: 0.20,
    usage: { input_tokens: 1000, cache_creation_input_tokens: 500, cache_read_input_tokens: 4000, output_tokens: 800 } },
  { kind: 'tool_result', content: [] },
  { kind: 'result', model: 'claude-opus-4-8', costUsd: 0.15,
    usage: { input_tokens: 200, cache_read_input_tokens: 1000, output_tokens: 300 } },
  { kind: 'result', model: 'claude-sonnet-4-6', costUsd: 0.02,
    usage: { input_tokens: 100, output_tokens: 90 } },
  { kind: 'result', model: 'claude-opus-4-8' }, // no usage → must be skipped
  null,
]

const s = summarizeUsage(log)
assert.strictEqual(s.turns, 3, 'counts only result events WITH usage')
assert.strictEqual(s.per.length, 2, 'two distinct models')

const opus = s.per.find((r) => r.model === 'claude-opus-4-8')
// in = input + cache_creation + cache_read, summed across both Opus turns:
// turn1 1000+500+4000=5500, turn2 200+0+1000=1200 → 6700
assert.strictEqual(opus.in, 6700, 'opus input incl. cache')
assert.strictEqual(opus.out, 1100, 'opus output 800+300')
assert.strictEqual(opus.cached, 5000, 'opus cache-read 4000+1000')

const sonnet = s.per.find((r) => r.model === 'claude-sonnet-4-6')
assert.strictEqual(sonnet.in, 100)
assert.strictEqual(sonnet.out, 90)
assert.strictEqual(sonnet.cached, 0)

assert.strictEqual(s.totalIn, 6800, 'grand total input')
assert.strictEqual(s.totalOut, 1190, 'grand total output')
assert.ok(Math.abs(s.totalCost - 0.37) < 1e-9, 'summed cost 0.20+0.15+0.02')
assert.strictEqual(s.haveCost, true)

// Empty / no-usage inputs must not throw and report zero turns.
const empty = summarizeUsage([])
assert.strictEqual(empty.turns, 0)
assert.strictEqual(empty.per.length, 0)
assert.strictEqual(empty.haveCost, false)
assert.strictEqual(summarizeUsage(null).turns, 0, 'null-safe')

console.log('✓ test-usage-summary: summarizeUsage aggregates per-model + totals correctly')

// ── usageReportLine — the exact ◆ control line the /usage command emits ──
// Multi-model + cost line (the log above): two models, so a total segment appears.
const multi = usageReportLine('claude-opus-4-8', log)
assert.ok(multi.startsWith('usage · 3 turns · '), 'header: turn count')
assert.ok(multi.includes('Opus 4.8: 6.7k in (5.0k cached) / 1.1k out'), 'per-model incl. cached')
assert.ok(multi.includes('Sonnet 4.6: 100 in / 90 out'), 'sub-1k tokens print raw')
assert.ok(multi.includes('· total 6.8k in / 1.2k out'), 'total segment when >1 model')
assert.ok(multi.includes('~$0.37 est'), 'summed cost, labelled est')
// The old "(no plan/rate-limit meters)" footer is GONE: the handler now appends a real
// plan-meter line (bridge/plan-meters.mjs). This line ends at the cost, and must never
// re-grow a claim about meters it doesn't own.
assert.ok(multi.endsWith('~$0.37 est'), 'line ends at cost — no scope footer')
assert.ok(!/plan|rate-limit|meter/i.test(multi), 'token/cost line makes no claim about plan meters')

// Single-model: no total segment (it would just repeat the per-model line).
const single = usageReportLine('claude-opus-4-8', [
  { kind: 'result', model: 'claude-opus-4-8', costUsd: 0.10, usage: { input_tokens: 2000, output_tokens: 500 } },
])
assert.ok(single.includes('1 turn ·') && !single.includes('turns'), 'singular "1 turn"')
assert.ok(!single.includes('· total '), 'no total segment for a single model')
assert.ok(single.includes('Opus 4.8: 2.0k in / 500 out · ~$0.10 est'), 'single-model line')

// No-cost turns → omit the cost segment entirely (never print "~$0.00 est").
const noCost = usageReportLine('claude-sonnet-4-6', [
  { kind: 'result', model: 'claude-sonnet-4-6', usage: { input_tokens: 1500, output_tokens: 300 } },
])
assert.ok(!noCost.includes('est'), 'no cost segment when no turn carried costUsd')

// Empty session → the friendly no-turns line, NOT the model gate.
assert.strictEqual(usageReportLine('claude-opus-4-8', []), 'usage · no completed turns yet this session')
assert.strictEqual(usageReportLine(null, []), 'usage · no completed turns yet this session', 'no model + no turns is not a gate trip')

// Non-Claude model → the legible gate line (Max's "on claude llms" ask).
assert.strictEqual(usageReportLine('gpt-4o', []), 'usage reporting is available on Claude models only')
assert.strictEqual(
  usageReportLine('some-local-model', [{ kind: 'result', model: 'some-local-model', usage: { input_tokens: 10, output_tokens: 5 } }]),
  'usage reporting is available on Claude models only', 'non-claude with turns still gated')

// A Hermes lane reports its own result usage for any model: no Claude gate there.
assert.strictEqual(
  usageReportLine('openai/gpt-5.6-luna', [{ kind: 'result', model: 'openai/gpt-5.6-luna', usage: { input_tokens: 1200, output_tokens: 50 } }], { runtime: 'hermes' }),
  'usage · 1 turn · openai/gpt-5.6-luna: 1.2k in / 50 out', 'hermes lane is never gated')
assert.strictEqual(usageReportLine('openai/gpt-5.6-luna', [], { runtime: 'hermes' }), 'usage · no completed turns yet this session')

// prettyModelId: friendly labels + raw fallback.
assert.strictEqual(prettyModelId('claude-opus-4-8'), 'Opus 4.8')
assert.strictEqual(prettyModelId('claude-sonnet-4-6'), 'Sonnet 4.6')
assert.strictEqual(prettyModelId('claude-haiku-4-5-20260101'), 'Haiku 4.5', 'trailing date ignored')
assert.strictEqual(prettyModelId('weird-model-x'), 'weird-model-x', 'raw fallback')
assert.strictEqual(prettyModelId(''), 'unknown')

// The `[1m]` long-context variant is a DIFFERENT model on a different rate — keep the suffix,
// or the report prints two identical "Opus 4.8" rows (real log, room 1TV7B59A). 2026-07-10.
assert.strictEqual(prettyModelId('claude-opus-4-8[1m]'), 'Opus 4.8 [1m]', '[1m] suffix preserved')
assert.strictEqual(prettyModelId('claude-fable-5[1m]'), 'Fable 5 [1m]')
assert.strictEqual(prettyModelId('opus[1m]'), 'opus[1m]', 'unmatched id keeps its raw form')
{
  const mixed = usageReportLine('claude-opus-4-8', [
    { kind: 'result', model: 'claude-opus-4-8', costUsd: 1, usage: { input_tokens: 5000, output_tokens: 400 } },
    { kind: 'result', model: 'claude-opus-4-8[1m]', costUsd: 2, usage: { input_tokens: 9000, output_tokens: 600 } },
  ])
  assert.ok(mixed.includes('Opus 4.8: 5.0k in / 400 out'), 'base opus row')
  assert.ok(mixed.includes('Opus 4.8 [1m]: 9.0k in / 600 out'), 'long-context opus row is distinguishable')
}

// Zero-token rows are dropped — the SDK stamps a `result` with a resolved model id even for
// turns that spent nothing (an interrupt, a no-op /compact), which printed `opus[1m]: 0 in /
// 0 out` in a real report. The turn COUNT still includes them; only the row is suppressed.
{
  const withDead = usageReportLine('claude-opus-4-8', [
    { kind: 'result', model: 'claude-opus-4-8', costUsd: 0.5, usage: { input_tokens: 3000, output_tokens: 200 } },
    { kind: 'result', model: 'opus[1m]', usage: { input_tokens: 0, output_tokens: 0 } },
  ])
  assert.ok(!withDead.includes('0 in / 0 out'), 'no dead 0/0 row')
  assert.ok(!withDead.includes('opus[1m]'), 'the empty model is not listed at all')
  assert.ok(withDead.includes('2 turns'), 'but it still counts as a completed turn')
  assert.ok(!withDead.includes('· total '), 'one PRINTED row → no redundant total segment')
}

// Every row empty → print them anyway rather than emit a modelless line.
{
  const allDead = usageReportLine('claude-opus-4-8', [{ kind: 'result', model: 'claude-opus-4-8', usage: { input_tokens: 0, output_tokens: 0 } }])
  assert.ok(allDead.includes('Opus 4.8: 0 in / 0 out'), 'all-zero session still names its model')
}

console.log('✓ test-usage-summary: usageReportLine renders gate / empty / single / multi / no-cost correctly')
console.log('✓ test-usage-summary: [1m] variants stay distinct + zero-token rows are dropped')

assert.strictEqual(codexUsageReportLine('gpt-5.6-sol', null), 'usage · no completed Codex turn yet')
const codexLine = codexUsageReportLine('gpt-5.6-sol', {
  context: { used: 63782, max: 353400 },
  total: { input_tokens: 95_944_733, cached_input_tokens: 93_587_456, output_tokens: 127_484 },
})
assert.ok(codexLine.includes('context 63.8k/353.4k (18%)'), 'Codex context uses last-request occupancy')
assert.ok(codexLine.includes('thread 95.9M processed (93.6M cached) / 127.5k out'), 'Codex lifetime processing is labelled separately')
console.log('✓ test-usage-summary: Codex usage separates current context from thread processing')
