// bridge/test-context-windows.mjs — self-check for correctContext (the BYOK
// context-meter correction). Run: `node bridge/test-context-windows.mjs`.
// No creds / no network. Feature: docs/00 — GLM ctx meter ran past 100% (Max
// 2026-07-04); the SDK's maxTokens is for the wrong model over ANTHROPIC_BASE_URL.
import assert from 'node:assert'
import { correctContext, windowForModel, envContextMax, isClaudeModel } from './context-windows.mjs'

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

console.log('test-context-windows: all assertions passed ✓')
