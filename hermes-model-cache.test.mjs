import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadHermesModelCache, normalizeHermesModelCache, saveHermesModelCache } from './hermes-model-cache.mjs'

test('Hermes host catalog cache validates, deduplicates, and survives a new room process', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hermes-models-'))
  const previous = process.env.TP_PAIR_ROOT
  process.env.TP_PAIR_ROOT = root
  try {
    const saved = saveHermesModelCache([
      { value: 'nous:openai/gpt-5.6-terra', displayName: 'Terra', description: 'Nous' },
      { value: 'nous:openai/gpt-5.6-terra', displayName: 'duplicate' },
      { value: '', displayName: 'invalid' },
    ])
    assert.deepEqual(saved, [{ value: 'nous:openai/gpt-5.6-terra', displayName: 'Terra', description: 'Nous' }])
    assert.deepEqual(loadHermesModelCache(), saved)
    assert.equal(fs.statSync(path.join(root, 'hermes-models.json')).mode & 0o777, 0o600)
  } finally {
    if (previous == null) delete process.env.TP_PAIR_ROOT
    else process.env.TP_PAIR_ROOT = previous
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Hermes host catalog cache rejects malformed input', () => {
  assert.deepEqual(normalizeHermesModelCache(null), [])
  assert.deepEqual(normalizeHermesModelCache([{ displayName: 'missing id' }]), [])
})
