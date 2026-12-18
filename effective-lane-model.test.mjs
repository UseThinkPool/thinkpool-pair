/* effective-lane-model.test.mjs — the model a lane ACTUALLY runs on.
 *
 * Regression: openStructured computed a truthful DISPLAY label from the provider's
 * configured model, but passed the RAW inherited `model` to startClaudeSession. The
 * SDK's `model` option overrides ANTHROPIC_MODEL from resolveProviderEnv(), so a GLM
 * lane opened while focused on a Fable lane showed `glm-4.6` in the chip and sent
 * `claude-fable-5` to https://api.z.ai/api/anthropic → 400 [1211][Unknown Model].
 *
 * The invariant: on a custom provider, an inherited Claude id NEVER reaches the wire.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { effectiveLaneModel } from './providers.mjs'

const GLM = '0fc13416-137d-4739-a101-3ef58d7185e2'   // shape of a real registry id (a UUID)

test('custom provider + inherited claudeish model → the provider’s configured model', () => {
  // The exact production failure: Fable lane focused, user opens a GLM lane.
  assert.equal(
    effectiveLaneModel({ provider: GLM, model: 'claude-fable-5', configuredModel: 'glm-4.6' }),
    'glm-4.6',
  )
})

test('custom provider + no configured model + claudeish input → no model sent', () => {
  // undefined, not null/'' — the SDK option must be OMITTED so the endpoint defaults.
  assert.equal(
    effectiveLaneModel({ provider: GLM, model: 'claude-fable-5', configuredModel: undefined }),
    undefined,
  )
})

test('custom provider + explicit non-claudeish model → honoured', () => {
  // A deliberate pick (/model, spawn_terminal({provider,model})) is not an inheritance leak,
  // even when it differs from the configured model.
  assert.equal(
    effectiveLaneModel({ provider: GLM, model: 'glm-4.5', configuredModel: 'glm-4.6' }),
    'glm-4.5',
  )
})

test('anthropic provider → passthrough, unchanged', () => {
  assert.equal(effectiveLaneModel({ provider: 'anthropic', model: 'claude-fable-5' }), 'claude-fable-5')
  assert.equal(effectiveLaneModel({ provider: null, model: 'claude-opus-4-8' }), 'claude-opus-4-8')
  assert.equal(effectiveLaneModel({ model: 'claude-sonnet-4-5' }), 'claude-sonnet-4-5')
  // No model on the built-in path → undefined (SDK picks its own default).
  assert.equal(effectiveLaneModel({ provider: 'anthropic' }), undefined)
})

test('custom provider + model equal to the configured model → honoured', () => {
  // Even if the configured model were itself claudeish (an Anthropic-compatible proxy
  // fronting a real Claude), an exact match is an explicit, valid choice.
  assert.equal(effectiveLaneModel({ provider: GLM, model: 'glm-4.6', configuredModel: 'glm-4.6' }), 'glm-4.6')
  assert.equal(
    effectiveLaneModel({ provider: GLM, model: 'claude-sonnet-4-5', configuredModel: 'claude-sonnet-4-5' }),
    'claude-sonnet-4-5',
  )
})

test('custom provider + no model → seeds from provider config', () => {
  assert.equal(effectiveLaneModel({ provider: GLM, model: null, configuredModel: 'glm-4.6' }), 'glm-4.6')
  assert.equal(effectiveLaneModel({ provider: GLM }), undefined)
})

test('every claudeish family is dropped across a provider boundary', () => {
  for (const m of ['claude-fable-5', 'claude-opus-4-8', 'anthropic/claude-3', 'Sonnet-4-5', 'haiku-4', 'FABLE-5']) {
    assert.equal(
      effectiveLaneModel({ provider: GLM, model: m, configuredModel: 'glm-4.6' }),
      'glm-4.6',
      `${m} must not reach a custom endpoint`,
    )
    assert.equal(
      effectiveLaneModel({ provider: GLM, model: m, configuredModel: null }),
      undefined,
      `${m} must not reach a custom endpoint even with no configured model`,
    )
  }
})
