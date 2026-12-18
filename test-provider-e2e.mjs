/* test-provider-e2e.mjs — acceptance (b): drive the sealed provider-add flow
   end-to-end exactly as the account.mjs `provider-add` handler does, against a
   THROWAWAY HOME (never the real ~/.thinkpool-pair). Proves:
     • the bridge generates a keypair, exposes providerPubKey (SPKI base64)
     • a payload sealed to that pubkey (as the dashboard would) unseals + persists
     • providers.json lands 0600 with the entry
     • the announce projection is NAME-ONLY (no key, no baseUrl)
   Run: node test-provider-e2e.mjs   (exit 0 = PASS) */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'

const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-prov-e2e-'))
process.env.HOME = TMP_HOME
process.env.USERPROFILE = TMP_HOME
const P = await import('./providers.mjs')

const DIR = path.join(TMP_HOME, '.thinkpool-pair')
const line = (s) => process.stdout.write(s + '\n')

// 1. Bridge announces its public key (as it would in presence).
const pubKey = P.publicKeyB64()
assert.ok(pubKey && pubKey.length > 300)
line(`  ✓ providerPubKey announced (SPKI base64, ${pubKey.length} chars)`)
assert.equal(fs.statSync(path.join(DIR, 'bridge-key.json')).mode & 0o777, 0o600)
line('  ✓ bridge-key.json is 0600')

// 2. Dashboard seals a fake provider to that pubkey — a real-size OpenAI-style key.
const fakeKey = 'FAKE-projkey-' + 'Zx9'.repeat(60)   // ~193 chars — raw RSA-2048 would overflow
const sealed = P.seal({ name: 'Fake OpenRouter', baseUrl: 'https://openrouter.ai/api', model: 'anthropic/claude-3.5-sonnet', key: fakeKey }, pubKey)
line(`  ✓ dashboard sealed the payload (key ${fakeKey.length} chars, envelope ${sealed.length} b64 chars)`)

// 3. Bridge handler path: unseal → addProvider (the account.mjs provider-add core).
const fields = P.unseal(sealed)
const res = P.addProvider(fields)
assert.ok(res.ok && res.id, 'addProvider succeeded')
line(`  ✓ bridge unsealed + persisted provider ${res.id}`)

// 4. providers.json landed 0600 with the entry (key present ON DISK, host-only).
const regFile = path.join(DIR, 'providers.json')
assert.equal(fs.statSync(regFile).mode & 0o777, 0o600, 'providers.json 0600')
const onDisk = JSON.parse(fs.readFileSync(regFile, 'utf8'))
assert.equal(onDisk.length, 1)
assert.equal(onDisk[0].key, fakeKey, 'full key persisted on the host only')
line('  ✓ providers.json is 0600 and holds the entry (key host-only)')

// 5. The announce is NAME-ONLY — no key material, no baseUrl anywhere.
const announce = P.announceProviders()
const blob = JSON.stringify(announce)
assert.ok(!blob.includes(fakeKey), 'no key in announce')
assert.ok(!/FAKE-projkey-|openrouter\.ai/.test(blob), 'no key prefix or baseUrl host in announce')
assert.ok(announce.some((p) => p.name === 'Fake OpenRouter' && !('key' in p) && !('baseUrl' in p)))
line(`  ✓ announce is name-only: ${blob}`)

// 6. The masked list exposes keyHint = last 4 chars only.
const masked = P.listProviders().find((p) => p.id === res.id)
assert.equal(masked.keyHint, fakeKey.slice(-4))
assert.ok(!('key' in masked) && !('baseUrl' in masked))
line(`  ✓ list keyHint = "${masked.keyHint}" (last 4 only), no key/baseUrl`)

// 7. Spawn env shape matches provider.mjs conventions exactly.
const env = P.resolveProviderEnv(res.id)
assert.deepEqual(env, { ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_AUTH_TOKEN: fakeKey, ANTHROPIC_MODEL: 'anthropic/claude-3.5-sonnet' })
line('  ✓ resolveProviderEnv → ANTHROPIC_BASE_URL/AUTH_TOKEN/MODEL')

// cleanup
fs.rmSync(TMP_HOME, { recursive: true, force: true })
line('\n  ✅ E2E PASS — sealed flow end-to-end, 0600 perms, name-only announce.')
