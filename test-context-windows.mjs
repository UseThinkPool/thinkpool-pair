// bridge/test-context-windows.mjs — self-check for correctContext (the BYOK
// context-meter correction). Run: `node bridge/test-context-windows.mjs`.
// No creds / no network. Feature: docs/00 — GLM ctx meter ran past 100% (Max
// 2026-07-04); the SDK's maxTokens is for the wrong model over ANTHROPIC_BASE_URL.
import assert from 'node:assert'
import { correctContext, contextUsageFromSdk, contextControlLine, windowForModel, envContextMax, isClaudeModel } from './context-windows.mjs'

const NO_ENV = {}

// ── windowForModel: substring match, most-specific first ─────────────────────
assert.strictEqual(windowForModel('glm-4.6'), 200_000, 'glm-4.6 → 200K')
assert.strictEqual(windowForModel('GLM-4.6'), 200_000, 'case-insensitive')
assert.strictEqual(windowForModel('glm-4.5-air'), 128_000, 'glm-4.5 → 128K')
assert.strictEqual(windowForModel('deepseek-v3.1'), 128_000, 'deepseek → 128K')
assert.strictEqual(windowForModel('deepseek-chat'), 128_000, 'deepseek variant → 128K')
assert.strictEqual(windowForModel('moonshotai/kimi-k2-0905'), 256_000, 'kimi-k2 → 256K')
assert.strictEqual(windowForModel('qwen/qwen3-coder'), 256_000, 'qwen3-coder → 256K')
assert.strictEqual(windowForModel('claude-opus-4-8'), null, 'claude → no map entry')
assert.strictEqual(windowForModel(''), null, 'empty → null')
assert.strictEqual(windowForModel(undefined), null, 'undefined → null')

// glm-4.6 must beat glm-4.5 (order-sensitive: 4.6 listed first).
assert.strictEqual(windowForModel('glm-4.6-turbo'), 200_000, '4.6 wins over 4.5 substring')

// ── 2026-10-26 CN rows: the generation split is order-sensitive ──────────────
// 'deepseek-v4' MUST sit above the blanket 'deepseek' row, or the V4.1 family
// inherits the V3 128K window and the meter over-fills by ~8x again.
assert.strictEqual(windowForModel('deepseek-v4.1-flash'), 1_048_576, 'deepseek v4.1 → 1M')
assert.strictEqual(windowForModel('deepseek/deepseek-v4.1-flash'), 1_048_576, 'OpenRouter-prefixed v4.1 → 1M')
assert.strictEqual(windowForModel('deepseek-v4-pro'), 1_048_576, 'deepseek v4-pro → 1M')
assert.strictEqual(windowForModel('deepseek-chat'), 128_000, 'legacy deepseek-chat keeps 128K')
assert.strictEqual(windowForModel('deepseek-v3.1'), 128_000, 'legacy v3.1 keeps 128K')

assert.strictEqual(windowForModel('glm-5.3'), 1_000_000, 'glm-5.3 → 1M')
assert.strictEqual(windowForModel('glm-5.3-flash'), 1_000_000, 'glm-5.3-flash → 1M')
assert.strictEqual(windowForModel('GLM-5.3'), 1_000_000, 'case-insensitive')
assert.strictEqual(windowForModel('glm-4.6'), 200_000, 'glm-4.6 unchanged')

assert.strictEqual(windowForModel('kimi-k3.1-pro'), 1_048_576, 'kimi k3.1 pro → 1M')
assert.strictEqual(windowForModel('moonshotai/kimi-k3.1-pro'), 1_048_576, 'prefixed kimi k3.1 → 1M')
assert.strictEqual(windowForModel('moonshotai/kimi-k2-0905'), 256_000, 'kimi-k2 unchanged')

assert.strictEqual(windowForModel('MiniMax-M3'), 1_000_000, 'MiniMax-M3 → 1M')
assert.strictEqual(windowForModel('minimax-m3.1-flash'), 1_000_000, 'MiniMax M3.1 Flash → 1M')

// End-to-end: the deepseek over-fill class is gone. 400k used against the SDK's
// Claude-shaped 100k max read "400%" and "over"; on the real window it is 38%.
{
  const out = correctContext({ used: 400_000, max: 100_000, pct: 400, model: 'deepseek-v4.1-flash' }, NO_ENV)
  assert.strictEqual(out.max, 1_048_576, 'max corrected to the V4.1 window')
  assert.strictEqual(out.pct, 38, 'pct recomputed: 400% → 38%')
  assert.strictEqual(out.over, false, 'no longer over the real window')
}

// ── isClaudeModel ────────────────────────────────────────────────────────────
for (const id of ['claude-opus-4-8', 'claude-sonnet-4-6', 'claude-3-5-haiku', 'anthropic/claude'])
  assert.ok(isClaudeModel(id), `${id} is Claude`)
for (const id of ['glm-4.6', 'deepseek-v3.1', 'kimi-k2', 'qwen3-coder', ''])
  assert.ok(!isClaudeModel(id), `${id} is not Claude`)

// ── envContextMax ────────────────────────────────────────────────────────────
assert.strictEqual(envContextMax({ TP_CONTEXT_MAX: '64000' }), 64_000, 'parses int')
assert.strictEqual(envContextMax({ TP_CONTEXT_MAX: '64000.9' }), 64_000, 'floors')
assert.strictEqual(envContextMax({}), null, 'unset → null')
assert.strictEqual(envContextMax({ TP_CONTEXT_MAX: '' }), null, 'empty → null')
assert.strictEqual(envContextMax({ TP_CONTEXT_MAX: '0' }), null, 'zero → null')
assert.strictEqual(envContextMax({ TP_CONTEXT_MAX: '-5' }), null, 'negative → null')
assert.strictEqual(envContextMax({ TP_CONTEXT_MAX: 'abc' }), null, 'non-numeric → null')

// ── correctContext: non-Claude gets the map window, pct recomputed ───────────
// GLM-4.6 at 150k used. SDK thought max was 100k → 150% (the reported bug).
// Corrected to 200k → 75%, not over.
{
  const out = correctContext({ used: 150_000, max: 100_000, pct: 150, model: 'glm-4.6' }, NO_ENV)
  assert.strictEqual(out.max, 200_000, 'max corrected to 200K')
  assert.strictEqual(out.pct, 75, 'pct recomputed on real window')
  assert.strictEqual(out.over, false, 'within window')
}

// True overflow: used > corrected window → pct clamps to 100, over:true.
{
  const out = correctContext({ used: 210_000, max: 100_000, pct: 210, model: 'glm-4.6' }, NO_ENV)
  assert.strictEqual(out.max, 200_000)
  assert.strictEqual(out.pct, 100, 'clamped to 100 — never a lying 210%')
  assert.strictEqual(out.over, true, 'flagged over window')
}

// ── Claude passthrough: map never fires, real window untouched ───────────────
{
  const raw = { used: 500_000, max: 1_000_000, pct: 50, model: 'claude-sonnet-4-6[1m]' }
  const out = correctContext(raw, NO_ENV)
  assert.strictEqual(out.max, 1_000_000, '1M path not regressed')
  assert.strictEqual(out.pct, 50, 'pct untouched')
  assert.strictEqual(out.over, undefined, 'no over flag on passthrough')
}
{
  const raw = { used: 100_000, max: 200_000, pct: 50, model: 'claude-opus-4-8' }
  const out = correctContext(raw, NO_ENV)
  assert.strictEqual(out.max, 200_000, '200K Claude path not regressed')
  assert.strictEqual(out.pct, 50)
}

// ── Unknown non-Claude id with no override: SUPPRESS (can't determine true window) ───
// The SDK's max is for the wrong model → a % off it misleads. Return null so the mode
// row + Session info show nothing, not a wrong number (Max, model-agnostic ctx, 2026-07-10).
{
  const out = correctContext({ used: 9, max: 10, pct: 90, model: 'some-mystery-model' }, NO_ENV)
  assert.strictEqual(out, null, 'unknown non-Claude id → suppressed (null)')
}
{
  // Suppressed even when the (wrong) pct is over 100 — no misleading number either way.
  const out = correctContext({ used: 99, max: 10, pct: 137, model: 'some-mystery-model' }, NO_ENV)
  assert.strictEqual(out, null, 'unknown non-Claude over-100 → suppressed (null)')
}
// ── Claude passthrough: a lying >100 pct is still clamped defensively ─────────
{
  const out = correctContext({ used: 1_100_000, max: 1_000_000, pct: 110, model: 'claude-sonnet-4-6' }, NO_ENV)
  assert.strictEqual(out.pct, 100, 'Claude lying pct clamped')
  assert.strictEqual(out.over, true)
}

// ── TP_CONTEXT_MAX override wins, even over the map and even for Claude ───────
{
  // Override beats the glm-4.6 map entry.
  const out = correctContext({ used: 40_000, max: 100_000, pct: 40, model: 'glm-4.6' }, { TP_CONTEXT_MAX: '80000' })
  assert.strictEqual(out.max, 80_000, 'override beats map')
  assert.strictEqual(out.pct, 50, 'pct on override window')
}
{
  // Override applies even to a Claude id (deliberate, explicit).
  const out = correctContext({ used: 40_000, max: 1_000_000, pct: 4, model: 'claude-opus-4-8' }, { TP_CONTEXT_MAX: '80000' })
  assert.strictEqual(out.max, 80_000, 'override applies to Claude too')
  assert.strictEqual(out.pct, 50)
}
{
  // Override + overflow → clamp + over.
  const out = correctContext({ used: 90_000, max: 100_000, pct: 90, model: 'unknown-x' }, { TP_CONTEXT_MAX: '80000' })
  assert.strictEqual(out.max, 80_000)
  assert.strictEqual(out.pct, 100)
  assert.strictEqual(out.over, true)
}

// ── Degenerate inputs never throw ────────────────────────────────────────────
assert.strictEqual(correctContext(null, NO_ENV), null, 'null ctx → null')
assert.strictEqual(correctContext(undefined, NO_ENV), undefined, 'undefined ctx → undefined')
{
  // Missing `used` on a mapped model: max still corrected, pct left as-is.
  const out = correctContext({ pct: 12, model: 'glm-4.6' }, NO_ENV)
  assert.strictEqual(out.max, 200_000, 'max corrected without used')
  assert.strictEqual(out.over, false)
}

// ── getContextUsage(): measure Claude against autoCompactThreshold when enabled ──
// Captured 2026-12-22 with Agent SDK 0.3.354 against a resumed COPY of room
// aa9dac33's session (no model turn, live room untouched). The 400k reading was
// forced with CLAUDE_CODE_AUTO_COMPACT_WINDOW=400000. autoWindowAhead was absent.
const CAPTURED_1M = {
  totalTokens: 366_511,
  maxTokens: 1_000_000,
  rawMaxTokens: 1_000_000,
  autoCompactThreshold: 967_000,
  isAutoCompactEnabled: true,
  autocompactSource: 'model-default',
  autoWindowAhead: null,
  percentage: 37,
  model: 'claude-opus-5-6',
}
const CAPTURED_400K = {
  totalTokens: 366_511,
  maxTokens: 400_000,
  rawMaxTokens: 400_000,
  autoCompactThreshold: 367_000,
  isAutoCompactEnabled: true,
  autocompactSource: 'env',
  autoWindowAhead: null,
  percentage: 92,
  model: 'claude-opus-5-6',
}
// Captured with the same forced 400k window on a fresh context (the shape the
// SDK returns just after compaction clears the conversation to low occupancy).
const CAPTURED_POST_COMPACT = {
  totalTokens: 24_620,
  maxTokens: 400_000,
  rawMaxTokens: 400_000,
  autoCompactThreshold: 367_000,
  isAutoCompactEnabled: true,
  autocompactSource: 'env',
  autoWindowAhead: null,
  percentage: 6,
  model: 'claude-opus-5-6',
}

{
  // Default 1M window: 100% is the 967k compaction threshold, not the 1M limit.
  const out = contextUsageFromSdk(CAPTURED_1M, NO_ENV)
  assert.deepStrictEqual(out, {
    used: 366_511, max: 967_000, pct: 38, model: 'claude-opus-5-6', autoCompact: true,
  })
}
{
  // Forced 400k window: 366,511 tokens is at the 367k compaction threshold.
  const out = contextUsageFromSdk(CAPTURED_400K, NO_ENV)
  assert.deepStrictEqual(out, {
    used: 366_511, max: 367_000, pct: 100, model: 'claude-opus-5-6', autoCompact: true,
  })
}
{
  // Just after compaction: the same threshold applies to the low new occupancy.
  const out = contextUsageFromSdk(CAPTURED_POST_COMPACT, NO_ENV)
  assert.deepStrictEqual(out, {
    used: 24_620, max: 367_000, pct: 7, model: 'claude-opus-5-6', autoCompact: true,
  })
}
{
  // Auto-compact disabled: keep the previous maxTokens / percentage calculation.
  const out = contextUsageFromSdk({ ...CAPTURED_400K, isAutoCompactEnabled: false }, NO_ENV)
  assert.deepStrictEqual(out, {
    used: 366_511, max: 400_000, pct: 92, model: 'claude-opus-5-6',
  })
}
{
  // Missing threshold: same fallback even if the enabled flag is true.
  const out = contextUsageFromSdk({ ...CAPTURED_400K, autoCompactThreshold: undefined }, NO_ENV)
  assert.deepStrictEqual(out, {
    used: 366_511, max: 400_000, pct: 92, model: 'claude-opus-5-6',
  })
}
{
  // Non-Claude BYOK model: must use its own known window, never Claude's 367k threshold.
  const out = contextUsageFromSdk({ ...CAPTURED_400K, model: 'deepseek-v4.1-flash' }, NO_ENV)
  assert.strictEqual(out.max, 1_048_576, 'non-Claude map still wins')
  assert.strictEqual(out.pct, 35, 'pct recomputed on real BYOK window')
  assert.equal('autoCompact' in out, false, 'no Claude auto-compact marker on BYOK')
}
{
  // Explicit operator override still wins and does not claim auto-compact.
  const out = contextUsageFromSdk(CAPTURED_POST_COMPACT, { TP_CONTEXT_MAX: '80000' })
  assert.strictEqual(out.max, 80_000)
  assert.strictEqual(out.pct, 31)
  assert.equal('autoCompact' in out, false, 'override supersedes the compaction threshold')
}
assert.strictEqual(contextUsageFromSdk(null, NO_ENV), null, 'null SDK usage → null')

// ── /context control line: legacy ctx keeps old wording; new ctx names auto-compaction ──
assert.strictEqual(
  contextControlLine(null),
  'Context usage unavailable until the runtime reports a completed turn',
)
assert.strictEqual(
  contextControlLine({ used: 322_308, max: 400_000, pct: 81, model: 'claude-opus-5-6' }),
  'Context \u00b7 322,308 / 400,000 tokens (81%)',
  'older stored usage without autoCompact still renders',
)
assert.strictEqual(
  contextControlLine({ used: 366_511, max: 367_000, pct: 100, model: 'claude-opus-5-6', autoCompact: true }),
  'Auto-compact progress \u00b7 366,511 / 367,000 tokens (100%)',
)

console.log('test-context-windows: all assertions passed ✓')
