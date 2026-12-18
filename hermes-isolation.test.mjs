import test from 'node:test'
import assert from 'node:assert/strict'
import { assertHermesIsolation } from './hermes-isolation.mjs'

test('Hermes isolation assertion requires each lane to advertise only its own marker', () => {
  assert.equal(assertHermesIsolation([
    'mcp__thinkpool__marker_alpha',
    'mcp__thinkpool__marker_beta',
  ], ['marker_alpha', 'marker_beta']), true)
  assert.throws(() => assertHermesIsolation([
    'mcp__thinkpool__marker_alpha mcp__thinkpool__marker_beta',
    'mcp__thinkpool__marker_beta',
  ], ['marker_alpha', 'marker_beta']), /advertised the other lane/)
  assert.throws(() => assertHermesIsolation([
    'missing',
    'mcp__thinkpool__marker_beta',
  ], ['marker_alpha', 'marker_beta']), /did not advertise its own/)
})
