import test from 'node:test'
import assert from 'node:assert/strict'
import { defaultStructuredMode, normalizeStructuredEffort, reasoningEffortsForLane, shouldDeferStructuredRuntime, structuredModeForSlice, structuredModeLocked, structuredModesForLane, structuredRuntimeCapability, structuredRuntimeForCommand, structuredRuntimeMetadata, structuredRuntimeSupportsFlow, structuredRuntimeSupportsMode } from './runtime-registry.mjs'

test('runtime registry provides the shared structured seam with Hermes Flow enabled', () => {
  assert.equal(structuredRuntimeForCommand('/usr/local/bin/claude'), 'claude')
  assert.equal(structuredRuntimeForCommand('codex'), 'codex')
  assert.equal(structuredRuntimeForCommand('/Users/test/.local/bin/thinkpool'), 'hermes')
  assert.equal(defaultStructuredMode('codex'), 'bypassPermissions')
  // Owner decision 2026-09-26: Claude lanes get the same full host control as Codex by default.
  assert.equal(defaultStructuredMode('claude'), 'bypassPermissions')
  assert.equal(defaultStructuredMode('hermes'), 'default')
  assert.equal(structuredRuntimeMetadata('hermes').protocol, 'acp')
  assert.equal(structuredRuntimeMetadata('hermes').nativeModelCatalog, true)
  assert.equal(structuredRuntimeMetadata('hermes').catalogRequiresSession, true)
  assert.equal(structuredRuntimeMetadata('claude').effortControl, true)
  assert.equal(structuredRuntimeMetadata('codex').effortControl, true)
  assert.equal(structuredRuntimeMetadata('codex').serviceTierControl, true)
  assert.equal(structuredRuntimeMetadata('claude').serviceTierControl, true)
  assert.equal(structuredRuntimeMetadata('claude').canSteer, true)
  assert.equal(structuredRuntimeMetadata('hermes').effortControl, true)
  assert.equal(structuredRuntimeSupportsFlow('hermes'), true)
  assert.equal(structuredRuntimeSupportsMode('hermes', 'acceptEdits'), true)
  assert.equal(structuredRuntimeSupportsMode('hermes', 'plan'), true)
  assert.equal(structuredRuntimeSupportsMode('hermes', 'bypassPermissions'), true)
  assert.equal(structuredRuntimeCapability('claude', 'terminal_interrupt')?.id, 'terminal_interrupt')
  assert.equal(structuredRuntimeCapability('codex', 'request_user_input')?.runtimeSupport.codex, 'native')
  assert.equal(structuredRuntimeCapability('hermes', 'lane_continuation')?.version, 1)
  assert.equal(structuredRuntimeCapability('unknown', 'terminal_interrupt'), null)
})

test('only a session-catalog runtime without a persisted catalog overrides lazy boot', () => {
  const idle = { defer: true, cwd: null, flowSessionId: null, flowTaskKey: null }
  assert.equal(shouldDeferStructuredRuntime({ runtime: 'hermes', models: [], ...idle }), false)
  assert.equal(shouldDeferStructuredRuntime({ runtime: 'hermes', models: [{ value: 'nous:model' }], ...idle }), true)
  assert.equal(shouldDeferStructuredRuntime({ runtime: 'claude', models: [], ...idle }), true)
  assert.equal(shouldDeferStructuredRuntime({ runtime: 'codex', models: [], ...idle }), true)
})

test('Hermes preserves disabled reasoning across persisted bridge restarts', () => {
  assert.equal(normalizeStructuredEffort('hermes', 'none'), 'none')
  assert.equal(normalizeStructuredEffort('hermes', 'minimal'), 'minimal')
  assert.equal(normalizeStructuredEffort('hermes', 'ultra'), 'ultra')
  assert.equal(normalizeStructuredEffort('hermes', null), null)
  assert.equal(normalizeStructuredEffort('hermes', 'xhigh'), 'xhigh')
  assert.deepEqual(reasoningEffortsForLane('hermes'), ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
  assert.equal(normalizeStructuredEffort('claude', 'none'), 'high')
  assert.equal(normalizeStructuredEffort('codex', 'unknown'), 'high')
})

test('Codex effort normalization follows model metadata, not lane role', () => {
  const models = [{ value: 'gpt-5.6-terra', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] }]
  const top = { model: 'gpt-5.6-terra', models, spawnDepth: 0 }
  assert.equal(normalizeStructuredEffort('codex', 'ultra', top), 'ultra')
  assert.equal(normalizeStructuredEffort('codex', 'ultra', { ...top, spawnedBy: 'parent', spawnDepth: 1 }), 'ultra')
  assert.deepEqual(reasoningEffortsForLane('codex', top), ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
})

test('Flow conductors and reviewers expose only their structural permission mode', () => {
  assert.equal(structuredModeLocked({ flowRole: 'conductor' }), true)
  assert.equal(structuredModeLocked({ flowRole: 'reviewer' }), true)
  assert.equal(structuredModeLocked({ sliceType: 'review' }), true)
  assert.equal(structuredModeLocked({ flowRole: 'builder' }), false)
  assert.deepEqual(structuredModesForLane('codex', { flowRole: 'conductor', mode: 'plan' }), ['plan'])
  assert.deepEqual(structuredModesForLane('codex', { flowRole: 'reviewer', mode: 'review' }), ['review'])
  assert.equal(structuredModesForLane('claude', { flowRole: 'builder', mode: 'bypassPermissions' }).includes('default'), true)
})

test('reviewers resolve to their structural mode before launch (claude via allowlist, not plan)', () => {
  assert.equal(structuredModeForSlice('codex', { sliceType: 'review', mode: 'bypassPermissions' }), 'review')
  assert.equal(structuredModeForSlice('codex', { flowRole: 'reviewer', mode: 'bypassPermissions' }), 'review')
  // Claude review lanes no longer start in plan: they run in bypassPermissions and are made
  // read-only by the deny-by-default allowlist in review-lane-policy.mjs (no permission card).
  assert.equal(structuredModeForSlice('claude', { sliceType: 'review', mode: 'bypassPermissions' }), 'bypassPermissions')
  assert.notEqual(structuredModeForSlice('claude', { sliceType: 'review', mode: 'bypassPermissions' }), 'plan')
  assert.equal(structuredModeForSlice('hermes', { flowRole: 'reviewer', mode: 'bypassPermissions' }), 'plan')
  assert.equal(structuredModeForSlice('hermes', { sliceType: 'review', mode: 'bypassPermissions' }), 'plan')
  assert.notEqual(structuredModeForSlice('hermes', { sliceType: 'review', mode: 'bypassPermissions' }), 'bypassPermissions')
  assert.deepEqual(structuredModesForLane('hermes', { flowRole: 'reviewer', mode: 'plan' }), ['plan'])
  assert.deepEqual(structuredModesForLane('hermes', { flowRole: 'conductor', mode: 'default' }), ['default'])
  assert.equal(structuredModeForSlice('codex', { sliceType: 'feature', mode: 'bypassPermissions' }), 'bypassPermissions')
})
