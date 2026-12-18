// haiku-suggest-optin.test.mjs: thinkpool's Haiku composer-prefill is off unless the host
// opts in, on every path. Claude Code's own native prompt suggestions are untouched.
import test from 'node:test'
import assert from 'node:assert/strict'
import { haikuSuggestAllowed } from './claude-session.mjs'

test('off by default on the subscription path and on every custom provider', () => {
  assert.equal(haikuSuggestAllowed({ provider: null, env: {} }), false)
  assert.equal(haikuSuggestAllowed({ provider: 'anthropic', env: {} }), false)
  assert.equal(haikuSuggestAllowed({ provider: 'byok-1', env: { TP_HAIKU_SUGGEST: '1' } }), false, 'never bills a BYOK key')
})

test('the host can opt in on the built-in path only', () => {
  assert.equal(haikuSuggestAllowed({ provider: null, env: { TP_HAIKU_SUGGEST: '1' } }), true)
  assert.equal(haikuSuggestAllowed({ provider: 'anthropic', env: { TP_HAIKU_SUGGEST: '1' } }), true)
  assert.equal(haikuSuggestAllowed({ provider: null, env: { TP_HAIKU_SUGGEST: 'true' } }), false, 'exact opt-in value')
})
