import test from 'node:test'
import assert from 'node:assert/strict'
import {
  codexModelReasoningEfforts,
  codexNativeReasoningEffort,
  normalizeCodexReasoningEffort,
  normalizeReasoningEffortList,
  reasoningEffortMeta,
  reasoningEffortsForLane,
} from './reasoning-effort.mjs'

const models = [
  { value: 'gpt-5.6-sol', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { value: 'gpt-5.6-terra', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { value: 'gpt-5.6-luna', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
]

test('Codex model metadata stays authoritative for reasoning effort', () => {
  assert.deepEqual(codexModelReasoningEfforts(models, 'gpt-5.6-sol'), ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
  assert.deepEqual(codexModelReasoningEfforts(models, 'gpt-5.6-luna'), ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(normalizeReasoningEffortList([{ effort: 'MAX' }, { effort: 'ultra' }, { effort: 'ultra' }, { effort: '../bad' }]), ['max', 'ultra'])
})

test('Ultra follows Codex model metadata independently of lane role', () => {
  const top = { model: 'gpt-5.6-terra', models, spawnDepth: 0 }
  assert.equal(reasoningEffortsForLane('codex', top).includes('ultra'), true)
  assert.equal(reasoningEffortsForLane('codex', { ...top, model: 'gpt-5.6-luna' }).includes('ultra'), false)
  assert.equal(reasoningEffortsForLane('codex', { ...top, spawnedBy: 'parent', spawnDepth: 1 }).includes('ultra'), true)
  assert.equal(reasoningEffortsForLane('codex', { ...top, sideParent: 'parent' }).includes('ultra'), true)
  assert.equal(reasoningEffortsForLane('codex', { ...top, flowRole: 'conductor' }).includes('ultra'), true)
  assert.equal(reasoningEffortsForLane('codex', { ...top, sliceType: 'review' }).includes('ultra'), true)
  assert.equal(reasoningEffortsForLane('codex', { ...top, scheduleRunId: 'scheduled' }).includes('ultra'), true)
})

test('Ultra passes through natively and falls back only when the model lacks it', () => {
  assert.equal(codexNativeReasoningEffort('ultra'), 'ultra')
  assert.equal(codexNativeReasoningEffort('xhigh'), 'xhigh')
  assert.equal(normalizeCodexReasoningEffort('ultra', {
    models,
    model: 'gpt-5.6-terra',
  }), 'ultra')
  assert.equal(normalizeCodexReasoningEffort('ultra', {
    models,
    model: 'gpt-5.6-luna',
  }), 'max')
})

test('Hermes exposes its complete native reasoning ladder with runtime-specific copy', () => {
  assert.deepEqual(reasoningEffortsForLane('hermes'), [
    'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra',
  ])
  assert.deepEqual(reasoningEffortMeta('none', 'hermes'), {
    id: 'none', label: 'Off', short: 'Off', hint: 'no model reasoning',
  })
  assert.equal(reasoningEffortMeta('ultra', 'hermes').hint, 'model’s top setting')
  assert.equal(reasoningEffortMeta('ultra').hint, 'max + native delegation')
})
