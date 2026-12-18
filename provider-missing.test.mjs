// provider-missing.test.mjs: a Claude lane bound to a registered provider that no
// longer resolves must never fall back to the host's Claude subscription login.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

// Throwaway HOME before import (providers.mjs resolves paths at module eval).
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-prov-missing-'))
process.env.HOME = TMP_HOME
process.env.USERPROFILE = TMP_HOME
const P = await import('./providers.mjs')

test('providerMissing: built-in and unset are never missing; a removed id is', () => {
  assert.equal(P.providerMissing(undefined), false)
  assert.equal(P.providerMissing(null), false)
  assert.equal(P.providerMissing('anthropic'), false)
  const r = P.addProvider({ name: 'OR', baseUrl: 'https://openrouter.ai/api', model: 'deepseek-v4.1-flash', key: 'FAKE-or' })
  assert.ok(r.ok)
  assert.equal(P.providerMissing(r.id), false)
  assert.ok(P.removeProvider(r.id)?.ok !== false)
  assert.equal(P.providerMissing(r.id), true)
  assert.equal(P.resolveProviderEnv(r.id), null, 'the null env that used to mean "host login"')
  assert.match(P.providerMissingReason(r.id), /not started.*does not fall back to the host's Claude login/)
})
