// provider-missing.wiring.test.mjs: source-shape half of provider-missing.test.mjs.
// Listed in run-tests.mjs SOURCE_SHAPE_TESTS (the packed artifact is minified).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'bridge.mjs'), 'utf8')

test('openStructured captures the provider env once and refuses a missing one at cold start', () => {
  assert.match(SRC, /const laneProviderEnv = runtime === 'claude' \? resolveProviderEnv\(provider\) : null/)
  assert.match(SRC, /const laneProviderUnavailable = runtime === 'claude' && !!provider && provider !== 'anthropic' && !laneProviderEnv/)
  assert.match(SRC, /admitStart: \(\) => \{\n\s+if \(laneProviderUnavailable\) return \{ ok: false, reason: providerMissingReason\(provider\) \}/)
  // Dispatch/Flow was removed 2026-12-16, so the conductor-env spread (buildConductorEnv)
  // is gone; the env must still spread the once-captured laneProviderEnv and must never
  // inline-resolve the provider.
  assert.match(SRC, /env: \{ \.\.\.process\.env, \.\.\.\(laneProviderEnv \|\| \{\}\), TP_MOCKUP_OUTBOX: mockupOutbox \}/)
  assert.doesNotMatch(SRC, /env: \{ \.\.\.process\.env, \.\.\.\(resolveProviderEnv\(provider\)/)
})

test('one-shots and recaps skip a missing provider instead of using the host login', () => {
  assert.match(SRC, /selectedRuntime\?\.runtime === 'claude' && !providerMissing\(selectedRuntime\.provider\)/)
  assert.match(SRC, /if \(s\.runtime === 'claude' && providerMissing\(s\.provider\)\) return \{ ok: false, message: providerMissingReason\(s\.provider\) \}/)
})
