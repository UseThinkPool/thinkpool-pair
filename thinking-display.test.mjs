// Reasoning display gate — the room showed tool calls and no prose because Opus 5
// defaults thinking `display` to "omitted" and the bridge never asked otherwise.
// These pin WHICH models may carry `thinking: {type:'adaptive'}`: sending it to a
// pre-4.6 Claude or a custom Anthropic-compatible provider is a 400, not a no-op.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { wantsSummarizedThinking, applyThinkingDisplay } from './thinking-display.mjs'

test('current-generation Claude models opt in', () => {
  for (const m of [
    'claude-opus-5-6', 'claude-opus-5-6[1m]', 'claude-opus-5-5', 'claude-opus-5',
    'claude-opus-5[1m]', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6',
    'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6',
    'claude-fable-5-2', 'claude-fable-5-1', 'claude-fable-5', 'claude-haiku-5-5',
    'opus', 'sonnet', 'haiku', 'fable', 'default',
  ]) assert.equal(wantsSummarizedThinking(m), true, m)
})

test('models that reject adaptive thinking stay untouched', () => {
  for (const m of [
    'claude-haiku-4-5', 'claude-sonnet-4-5', 'claude-sonnet-4-20250514',
    'claude-opus-4-5', 'claude-opus-4-1-20250805', 'claude-sonnet-3-7',
    'glm-5.2', 'gpt-5.6-sol', 'nous:z-ai/glm-5.2', '',
  ]) assert.equal(wantsSummarizedThinking(m), false, m)
})

test('a custom Anthropic-compatible provider never receives the parameter', () => {
  assert.equal(wantsSummarizedThinking('claude-opus-5', { ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic' }), false)
})

test('applyThinkingDisplay sets and clears across a model switch', () => {
  const opts = { env: {} }
  applyThinkingDisplay(opts, 'claude-opus-5-6')
  assert.deepEqual(opts.thinking, { type: 'adaptive', display: 'summarized' })
  applyThinkingDisplay(opts, 'claude-haiku-4-5')
  assert.equal('thinking' in opts, false)
  applyThinkingDisplay(opts, 'claude-haiku-5-5')
  assert.deepEqual(opts.thinking, { type: 'adaptive', display: 'summarized' })
})
