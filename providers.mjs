/* ─────────────────────────────────────────────────────────────
   providers.mjs — the bridge's LLM-provider REGISTRY (multi-BYOK).

   Slice 1 of the multi-provider BYOK feature (spec:
   docs/specs/2026-07-05-llm-provider-registry.md). Lets a user register
   extra Anthropic-compatible providers (name + base url + model + API
   key) on their OWN bridge; a Code lane can then spawn against any
   registered provider by id. Keys live ONLY on the bridge host — they are
   never broadcast, never written to the DB, never in an announce.

   This module owns:
     • providers.json   — the registry ({id,name,baseUrl,model,key,addedAt}[]), 0600
     • bridge-key.json  — the bridge's RSA keypair, 0600 (host-only)
     • seal/unseal      — the hybrid envelope the dashboard uses to hand the
                          bridge a key WITHOUT it ever crossing the wire in the
                          clear (RSA-OAEP wraps an AES-256-GCM session key).
     • env resolution   — {ANTHROPIC_BASE_URL,ANTHROPIC_AUTH_TOKEN,ANTHROPIC_MODEL}
                          for a chosen provider id, matching provider.mjs conventions.

   The built-in `anthropic` provider (the host's regular Claude login) is
   IMPLICIT: never stored, never removable, always present. A lane with no
   provider id runs the default Claude path unchanged.

   ── Why HYBRID sealing, not raw RSA ──────────────────────────────────
   RSA-OAEP-2048/SHA-256 caps plaintext at 190 bytes. A real payload —
   {name,baseUrl,model,key} with e.g. an OpenAI `sk-proj-…` key (~164 chars)
   plus JSON overhead — blows past that and RSA encrypt throws. So `sealed`
   is a hybrid envelope: RSA-OAEP wraps a fresh 32-byte AES key, AES-256-GCM
   encrypts the payload. Both ends are WebCrypto-native (browser dashboard
   seals, Node bridge unseals). Envelope shape (base64 of UTF8 JSON):
     { v:1, ek:base64(RSA-OAEP(aesKeyRaw)), iv:base64(12B), ct:base64(gcmCiphertext||16B-tag) }
   WebCrypto's subtle.encrypt returns ciphertext||tag concatenated; Node's
   createDecipheriv wants the tag separately, so unseal splits the last 16.

   ── Auth (see account.mjs handlers) ─────────────────────────────────
   The account channel `tpacct:<uid>` is a PUBLIC realtime channel (no
   config.private:true), so it is NOT RLS-gated — the sender is verified at
   the application layer (getUser(jwt).id === owner uid) before any registry
   mutation. This module stays transport-agnostic; the caller does auth.
   ───────────────────────────────────────────────────────────── */
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { claudeish } from './event-id.mjs'
import { normalizeProviderLabel, resolveProviderLabel } from './provider-label.mjs'
import {
  DEFAULT_RESILIENCE_POLICY,
  resilienceProjection,
  resolveAttemptTarget,
  validateResiliencePolicy,
} from './provider-resilience.mjs'

const DIR       = path.join(os.homedir(), '.thinkpool-pair')
const REG_FILE  = path.join(DIR, 'providers.json')
const KEY_FILE  = path.join(DIR, 'bridge-key.json')

// The built-in provider id — always present, never stored, never removable.
export const BUILTIN_ID = 'anthropic'

function ensureDir() { try { fs.mkdirSync(DIR, { recursive: true, mode: 0o700 }) } catch { /* noop */ } }

// ── registry load / save ───────────────────────────────────────────────
/** @returns {Array<{id:string,name:string,provider?:string|null,baseUrl:string,model?:string,key:string,addedAt:number,resilience?:object}>} */
export function loadProviders() {
  try {
    const arr = JSON.parse(fs.readFileSync(REG_FILE, 'utf8'))
    return Array.isArray(arr) ? arr.filter((p) => p && p.id && p.id !== BUILTIN_ID) : []
  } catch { return [] }
}

function saveProviders(arr) {
  ensureDir()
  fs.writeFileSync(REG_FILE, JSON.stringify(arr, null, 2), { mode: 0o600 })
  // Writing with { mode } only applies on CREATE; harden an existing file too.
  try { fs.chmodSync(REG_FILE, 0o600) } catch { /* noop */ }
}

// ── keypair ─────────────────────────────────────────────────────────────
// Generate an RSA-OAEP-2048 keypair on first run, persist 0600, return the
// public key as SPKI base64 (what the dashboard imports) + the private key
// object (for unseal). Idempotent: a persisted key is reused.
let _keyCache = null
export function ensureKeypair() {
  if (_keyCache) return _keyCache
  ensureDir()
  try {
    const saved = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'))
    if (saved?.publicKeyB64 && saved?.privateKeyPem) {
      _keyCache = {
        publicKeyB64: saved.publicKeyB64,
        privateKey: crypto.createPrivateKey({ key: saved.privateKeyPem, format: 'pem' }),
      }
      return _keyCache
    }
  } catch { /* generate below */ }

  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const publicKeyB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' })
  fs.writeFileSync(KEY_FILE, JSON.stringify({ publicKeyB64, privateKeyPem, createdAt: Date.now() }, null, 2), { mode: 0o600 })
  try { fs.chmodSync(KEY_FILE, 0o600) } catch { /* noop */ }
  _keyCache = { publicKeyB64, privateKey }
  return _keyCache
}

/** SPKI base64 public key for the announce (`providerPubKey`). */
export function publicKeyB64() { return ensureKeypair().publicKeyB64 }

// Stable, public machine identity for terminal ownership. `host` is a display
// label and can be "localhost" on multiple computers; this fingerprint is tied
// to the bridge's existing keypair without exposing private material. Accepting
// an explicit public key keeps the identity primitive directly testable.
export function bridgeHostId(pubKey = publicKeyB64()) {
  return crypto.createHash('sha256').update(pubKey).digest('hex').slice(0, 32)
}

// ── seal / unseal (hybrid RSA-OAEP + AES-256-GCM) ───────────────────────
// seal() is here so the UNIT can drive both ends node-side; the real seal
// happens in the browser dashboard via WebCrypto against the same envelope.
/** @param {object} payload  @param {string=} pubKeyB64  → base64(envelope JSON) */
export function seal(payload, pubKeyB64) {
  const spkiB64 = pubKeyB64 || publicKeyB64()
  const publicKey = crypto.createPublicKey({ key: Buffer.from(spkiB64, 'base64'), format: 'der', type: 'spki' })
  const aesKey = crypto.randomBytes(32)
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv)
  const enc = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  const ek = crypto.publicEncrypt(
    { key: publicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    aesKey,
  )
  const envelope = {
    v: 1,
    ek: ek.toString('base64'),
    iv: iv.toString('base64'),
    ct: Buffer.concat([enc, tag]).toString('base64'),   // ct||tag, matches WebCrypto
  }
  return Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64')
}

/**
 * Decrypt a sealed envelope with the bridge private key. Returns the parsed
 * payload object, or throws. Callers MUST catch and answer ok:false WITHOUT
 * logging the ciphertext or plaintext (security invariant d).
 * @param {string} sealedB64  base64(envelope JSON)
 */
export function unseal(sealedB64) {
  const { privateKey } = ensureKeypair()
  const env = JSON.parse(Buffer.from(String(sealedB64 || ''), 'base64').toString('utf8'))
  if (!env || env.v !== 1 || !env.ek || !env.iv || !env.ct) throw new Error('bad envelope')
  const aesKey = crypto.privateDecrypt(
    { key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    Buffer.from(env.ek, 'base64'),
  )
  const iv = Buffer.from(env.iv, 'base64')
  const ctTag = Buffer.from(env.ct, 'base64')
  if (ctTag.length < 16) throw new Error('bad ciphertext')
  const tag = ctTag.subarray(ctTag.length - 16)
  const ct = ctTag.subarray(0, ctTag.length - 16)
  const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, iv)
  decipher.setAuthTag(tag)
  const dec = Buffer.concat([decipher.update(ct), decipher.final()])
  return JSON.parse(dec.toString('utf8'))
}

// ── CRUD ────────────────────────────────────────────────────────────────
/* Local-LLM exception (2026-07-10): a provider on the SAME machine (LM Studio,
   llama.cpp — both speak the Anthropic Messages API natively) is allowed over
   plain http and without a key. Both relaxations are LOOPBACK-ONLY:
     • https-only stays for every remote host — a key on plaintext http across a
       real wire is the leak the rule exists to stop; on 127.0.0.1 there is no wire.
     • key-required stays for every remote host — local servers simply don't take
       one (resolveProviderEnv synthesizes a placeholder token so the SDK doesn't
       fall back to the host's Claude login against a localhost URL). */
export function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '')
  // 127/8 must be a LITERAL IPv4 — '127.evil.io' is a DNS name that can resolve
  // anywhere, so a bare startsWith('127.') would be a spoofable hole.
  return h === 'localhost' || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)
}

function validate({ name, baseUrl, key }) {
  if (!name || typeof name !== 'string' || !name.trim()) return 'name is required'
  let u
  try { u = new URL(String(baseUrl)) } catch { return 'baseUrl must be a valid https url' }
  const local = isLoopbackHost(u.hostname)
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
    return 'baseUrl must be https (plain http is allowed only for localhost)'
  }
  if (!local && (!key || typeof key !== 'string' || !key.trim())) return 'key is required'
  return null
}

/**
 * Append a provider. `fields` = {name, provider?, baseUrl, model?, key} (already unsealed).
 * @returns {{ok:true,id:string} | {ok:false,error:string}}
 */
export function addProvider(fields) {
  const err = validate(fields || {})
  if (err) return { ok: false, error: err }
  const arr = loadProviders()
  const id = crypto.randomUUID()
  const baseUrl = String(fields.baseUrl).trim()
  const next = {
    id,
    name: String(fields.name).trim(),
    provider: resolveProviderLabel({ provider: fields.provider, baseUrl }),
    baseUrl,
    model: fields.model ? String(fields.model).trim() : undefined,
    key: fields.key ? String(fields.key).trim() : '',   // '' = keyless local provider
    addedAt: Date.now(),
  }
  const nextModel = next.model || ''
  const nextGroup = providerGroup(next)
  const sameGroup = arr.filter((p) => providerGroup(p) === nextGroup)

  // Re-adding a key that is already on the bridge without a model is a silent
  // no-op that would otherwise leave an invisible blank row behind.
  if (!nextModel) {
    if (sameGroup.length) return { ok: false, error: 'this key is already on the bridge' }
    arr.push(next)
    saveProviders(arr)
    return { ok: true, id }
  }

  if (sameGroup.some((p) => String(p.model || '').trim() === nextModel)) {
    return { ok: false, error: `${nextModel} is already registered on this provider` }
  }

  // A key that was added without a model already owns its row. Re-adding it
  // with a first model fills that row, just like addProviderModel does.
  const emptyRow = sameGroup.find((p) => !String(p.model || '').trim())
  if (emptyRow) {
    const providerLabel = next.provider || resolveProviderLabel({ provider: emptyRow.provider, baseUrl: emptyRow.baseUrl })
    const defaultPrefix = providerLabel || brandOf(emptyRow.name || next.name)
    const incomingName = next.name
    emptyRow.model = nextModel
    if (providerLabel) emptyRow.provider = providerLabel
    emptyRow.name = incomingName && incomingName.toLocaleLowerCase() !== defaultPrefix.toLocaleLowerCase()
      ? incomingName
      : defaultModelRowName(defaultPrefix, emptyRow.name || next.name, nextModel)
    saveProviders(arr)
    return { ok: true, id: emptyRow.id }
  }

  arr.push(next)
  saveProviders(arr)
  return { ok: true, id }
}

/**
 * Add ANOTHER model to an already-registered provider — without the user ever
 * retyping the key (Max, 2026-07-09). The registry's unit is a {provider,model}
 * pair, not a provider, and `buildSwitchMenu` already groups rows by brand
 * ("Z.ai GLM 4.5" / "Z.ai GLM Air" collapse under one "z.ai" header) — so a new
 * model is simply a CLONE of the source row with a fresh id and a new model.
 * No schema change, no new menu shape.
 *
 * The clone copies `key` + `baseUrl` HOST-SIDE from the row that already holds
 * them, so no key material crosses the wire for this operation — the caller's
 * RPC carries no `sealed` envelope at all (see account.mjs `provider-add-model`).
 *
 * @param {{id:string, model:string, name?:string}} fields  id = the SOURCE provider
 * @returns {{ok:true,id:string} | {ok:false,error:string}}
 */
export function addProviderModel({ id, model, name } = {}) {
  if (!id || id === BUILTIN_ID) return { ok: false, error: 'the built-in Anthropic provider has no key to reuse' }
  if (!model || typeof model !== 'string' || !model.trim()) return { ok: false, error: 'model is required' }
  const arr = loadProviders()
  const src = arr.find((p) => p.id === id)
  if (!src) return { ok: false, error: 'no such provider' }

  const nextModel = String(model).trim()
  const srcGroup = providerGroup(src)
  const srcProvider = resolveProviderLabel({ provider: src.provider, baseUrl: src.baseUrl })
  // An endpoint+key+model triple is the identity of a row. Two different keys
  // on the same endpoint are different providers, so the same model is allowed
  // on each; a second row on the SAME key would switch to nothing new.
  if (arr.some((p) => providerGroup(p) === srcGroup && String(p.model || '').trim() === nextModel)) {
    return { ok: false, error: `${nextModel} is already registered on this provider` }
  }

  const explicitName = name && String(name).trim()

  // A key added with no model yet already owns a row for this group. The first
  // model fills that row instead of leaving a blank row beside a clone.
  const emptyRow = arr.find((p) => providerGroup(p) === srcGroup && !String(p.model || '').trim())
  if (emptyRow) {
    const providerLabel = srcProvider || resolveProviderLabel({ provider: emptyRow.provider, baseUrl: emptyRow.baseUrl })
    emptyRow.model = nextModel
    if (providerLabel) emptyRow.provider = providerLabel
    emptyRow.name = explicitName || defaultModelRowName(providerLabel, src.name || emptyRow.name, nextModel)
    saveProviders(arr)
    return { ok: true, id: emptyRow.id }
  }

  const nextName = explicitName || defaultModelRowName(srcProvider, src.name, nextModel)
  const newId = crypto.randomUUID()
  arr.push({
    id: newId,
    name: nextName,
    provider: srcProvider,
    baseUrl: src.baseUrl,   // copied host-side
    model: nextModel,
    key: src.key,           // copied host-side — never re-sent by the client
    // A cloned credential is not consent to retry it. Each row needs its own
    // explicit Phase-1 opt-in, even when both rows share the same endpoint/key.
    resilience: { ...DEFAULT_RESILIENCE_POLICY, retryOn: [...DEFAULT_RESILIENCE_POLICY.retryOn], circuit: { ...DEFAULT_RESILIENCE_POLICY.circuit }, fallback: [] },
    addedAt: Date.now(),
  })
  saveProviders(arr)
  return { ok: true, id: newId }
}

/**
 * First name token — the brand, matching code-constants.js `brandKey`. "Z.ai GLM
 * 4.5" → "Z.ai". Used to derive a default name for a cloned row so the switch
 * menu groups it under the SAME header as its source.
 */
function brandOf(name) {
  const first = String(name || '').trim().split(/\s+/)[0]
  return first || 'Provider'
}

function defaultModelRowName(providerLabel, fallbackName, model) {
  return `${providerLabel || brandOf(fallbackName)} ${model}`.trim()
}

/**
 * Remove a provider by id. The built-in `anthropic` refuses.
 * @returns {{ok:true} | {ok:false,error:string}}
 */
export function removeProvider(id) {
  if (!id || id === BUILTIN_ID) return { ok: false, error: 'the built-in Anthropic provider cannot be removed' }
  const arr = loadProviders()
  const next = arr.filter((p) => p.id !== id)
  if (next.length === arr.length) return { ok: false, error: 'no such provider' }
  saveProviders(next)
  return { ok: true }
}

/* ── the provider GROUP token (Max, 2026-07-09) ──────────────────────────
   Two registry rows are the SAME PROVIDER when they point at the same endpoint
   with the same key — they differ only in which model they ask it for. That is
   the identity that matters: it decides whether the switch menu unites them, and
   whether switching between them needs a fresh agent (it doesn't — same env).

   Before this, the clients grouped on `brandKey(name)`: the first whitespace token
   of the user's DISPLAY NAME, lowercased. "GLM" → `glm`, "GLM-5.2" → `glm5.2`, so
   Max's two models on one z.ai key rendered as two unrelated providers, each
   threatening to restart his agent. Identity was being derived from a label.

   `group` is a one-way digest of baseUrl + key, NOT either value. It is safe on
   the announce (which deliberately carries neither): a 12-hex prefix reveals only
   *sameness*, and preimaging it means preimaging the key. The built-in Anthropic
   has no stored key, so it gets the literal 'anthropic' — it groups with nothing.

   NUL-separated so ("https://a.io/x", "key") and ("https://a.io/xkey", "") can't
   collide into one group. */
export function providerGroup(p) {
  if (!p || p.id === BUILTIN_ID) return BUILTIN_ID
  return crypto.createHash('sha256')
    .update(`${p.baseUrl || ''}\0${p.key || ''}`)
    .digest('hex')
    .slice(0, 12)
}

/**
 * Do these two registered providers share an endpoint AND a key? Then a switch
 * between them changes only ANTHROPIC_MODEL — the child's env is otherwise
 * identical, so the live session can just setModel() and keep its context
 * instead of being torn down and recapped. Built-in ↔ custom is never same-env.
 */
export function sameProviderEnv(idA, idB) {
  const a = effectiveId(idA), b = effectiveId(idB)
  if (a === BUILTIN_ID || b === BUILTIN_ID) return a === b   // both built-in, or one of them
  const arr = loadProviders()
  const pa = arr.find((x) => x.id === a), pb = arr.find((x) => x.id === b)
  if (!pa || !pb) return false                                // unknown id → never same
  return providerGroup(pa) === providerGroup(pb)
}

const effectiveId = (p) => (!p || p === BUILTIN_ID) ? BUILTIN_ID : String(p)

/** The model a registered provider is configured to ask for (null for built-in/unknown). */
export function providerModel(id) {
  if (!id || id === BUILTIN_ID) return null
  return loadProviders().find((x) => x.id === id)?.model || null
}

/**
 * Persist one custom provider row's Phase-1 same-target policy. This is a
 * host-local primitive: account RPC/UI wiring deliberately lives elsewhere.
 *
 * `policy` may be a complete v1 policy, or a boolean for the conservative
 * Phase-1 preset. Fallback declarations are rejected here: alternate targets
 * require the later explicit-consent flow, so this API can never turn one on.
 */
export function setProviderResiliencePolicy(id, policy) {
  if (!id || id === BUILTIN_ID) return { ok: false, error: 'the built-in Anthropic provider cannot use resilience policy' }
  const arr = loadProviders()
  const provider = arr.find((p) => p.id === id)
  if (!provider) return { ok: false, error: 'no such provider' }

  const input = typeof policy === 'boolean'
    ? { ...DEFAULT_RESILIENCE_POLICY, enabled: policy, retryOn: [...DEFAULT_RESILIENCE_POLICY.retryOn], circuit: { ...DEFAULT_RESILIENCE_POLICY.circuit }, fallback: [] }
    : policy
  const checked = validateResiliencePolicy(input, { providers: arr, primaryProviderId: id })
  if (!checked.ok) return { ok: false, error: checked.error }
  if (checked.value.fallback.length) return { ok: false, error: 'fallback is not available in Phase 1' }
  // An enabled controller must have a configured exact model for its safe
  // target record. A disabled policy remains valid for legacy/no-model rows.
  if (checked.value.enabled && !resolveAttemptTarget({ providers: arr, providerId: id, model: provider.model })) {
    return { ok: false, error: 'an enabled resilience policy requires an exact configured model' }
  }

  const next = arr.map((p) => p.id === id ? { ...p, resilience: checked.value } : p)
  saveProviders(next)
  return { ok: true, resilience: resilienceProjection(checked.value) }
}

/**
 * Resolve a custom provider's persisted policy for bridge wiring without ever
 * returning host credentials or endpoint data. Missing policy is safely
 * disabled; malformed stored policy, built-in, unknown, and model-less targets
 * fail closed with null.
 */
export function resolveProviderResiliencePolicy(id) {
  if (!id || id === BUILTIN_ID) return null
  const providers = loadProviders()
  const provider = providers.find((p) => p.id === id)
  if (!provider) return null
  const checked = validateResiliencePolicy(provider.resilience, { providers, primaryProviderId: id })
  if (!checked.ok) return null
  const target = resolveAttemptTarget({ providers, providerId: id, model: provider.model })
  if (!target) return null
  return { policy: resilienceProjection(checked.value), target }
}

// ── read-only projections (never expose the raw key) ────────────────────
/** Masked list for the dashboard: keyHint = last 4 chars only. Built-in first. */
export function listProviders() {
  const custom = loadProviders().map((p) => ({
    id: p.id,
    name: p.name,
    provider: resolveProviderLabel({ provider: p.provider, baseUrl: p.baseUrl }),
    model: p.model || null,
    group: providerGroup(p),
    keyHint: keyHint(p.key),
    resilience: resilienceProjection(p.resilience),
  }))
  return [{ id: BUILTIN_ID, name: 'Anthropic (Claude)', provider: 'Anthropic', model: null, group: BUILTIN_ID, keyHint: null, resilience: null }, ...custom]
}

/** Resolvable choices for the agents' provider parameter. A key without a
 *  configured model cannot run a lane, so it is never offered as a choice. Each
 *  label is unique and resolves back to its row through resolveProviderRef(). */
export function providerChoiceEntries(providers = announceProviders()) {
  const rows = (Array.isArray(providers) ? providers : [])
    .filter((p) => p && p.id !== BUILTIN_ID && String(p.model || '').trim())
  const candidates = rows.map((p) => {
    const model = String(p.model).trim()
    const explicit = resolveProviderLabel({ provider: p.provider, baseUrl: p.baseUrl })
    const base = explicit || String(p.name || '').trim() || String(p.id).trim()
    const name = String(p.name || '').trim()
    return {
      id: p.id,
      primary: `${base} (${model})`,
      byName: name ? `${name} (${model})` : null,
    }
  })
  const counts = new Map()
  for (const c of candidates) {
    const key = c.primary.toLocaleLowerCase()
    counts.set(key, (counts.get(key) || 0) + 1)
  }
  const used = new Set()
  return candidates.map((c) => {
    let label = c.primary
    if (counts.get(label.toLocaleLowerCase()) > 1 && c.byName) label = c.byName
    if (used.has(label.toLocaleLowerCase())) {
      const suffix = String(c.id).slice(0, 8)
      let attempt = `${c.primary} [${suffix}]`
      let n = 1
      while (used.has(attempt.toLocaleLowerCase())) attempt = `${c.primary} [${suffix}-${n++}]`
      label = attempt
    }
    used.add(label.toLocaleLowerCase())
    return { id: c.id, label }
  })
}

export function providerChoiceLabels(providers = announceProviders()) {
  return providerChoiceEntries(providers).map((entry) => entry.label).join(', ')
}

/** Name-only projection for the announce/presence payload — NO key, NO baseUrl. */
export function announceProviders() {
  const custom = loadProviders().map((p) => ({
    id: p.id,
    name: p.name,
    provider: resolveProviderLabel({ provider: p.provider, baseUrl: p.baseUrl }),
    model: p.model || null,
    group: providerGroup(p),
  }))
  return [{ id: BUILTIN_ID, name: 'Anthropic (Claude)', provider: 'Anthropic', model: null, group: BUILTIN_ID }, ...custom]
}

/**
 * Resolve an agent-facing provider reference without ever falling through to the
 * built-in Claude login. Accept an exact id, a unique case-insensitive display
 * name, or a unique configured model. Unknown/ambiguous references return null
 * so callers can fail closed and show the current safe choices.
 */
export function resolveProviderRef(ref) {
  if (!ref || ref === BUILTIN_ID) return BUILTIN_ID
  const raw = String(ref).trim()
  if (!raw) return BUILTIN_ID
  const providers = loadProviders()
  const exact = providers.find((provider) => provider.id === raw)
  if (exact) return exact.id
  const needle = raw.toLocaleLowerCase()
  const matches = new Set()

  // Every choice string providerChoiceLabels() emits resolves back to its row.
  for (const entry of providerChoiceEntries(providers)) {
    if (entry.label.toLocaleLowerCase() === needle) matches.add(entry.id)
  }

  // The provider label itself resolves when exactly one row WITH A MODEL has it.
  for (const provider of providers) {
    if (!String(provider.model || '').trim()) continue
    const label = resolveProviderLabel({ provider: provider.provider, baseUrl: provider.baseUrl })
    if (label && label.toLocaleLowerCase() === needle) matches.add(provider.id)
  }

  // Legacy exact name / model references stay supported, still fail-closed on ambiguity.
  for (const provider of providers) {
    if (
      String(provider.name || '').trim().toLocaleLowerCase() === needle
      || String(provider.model || '').trim().toLocaleLowerCase() === needle
    ) matches.add(provider.id)
  }
  return matches.size === 1 ? [...matches][0] : null
}

/**
 * id → name map for the ROOM announce's per-lane provider projection (name-only,
 * NEVER key or baseUrl). Built once per announce so a cross-device viewer resolves
 * a lane's provider badge without the owner's account-channel registry. Built-in
 * `anthropic` is omitted (the default path shows no badge). A stale/removed id has
 * no entry; the caller falls back to the bare id (a random UUID — not key material).
 * @returns {Record<string,string>}
 */
export function providerNameMap() {
  const m = {}
  for (const p of loadProviders()) {
    if (p?.id && p.id !== BUILTIN_ID) m[p.id] = resolveProviderLabel({ provider: p.provider, baseUrl: p.baseUrl }) || p.name
  }
  return m
}

function keyHint(key) {
  const k = String(key || '')
  return k.length <= 4 ? k : k.slice(-4)
}

/**
 * Resolve the spawn env for a provider id, matching provider.mjs conventions
 * exactly (ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN / ANTHROPIC_MODEL).
 * Built-in / unknown id → null (the caller leaves the default Claude env intact).
 * @returns {{ANTHROPIC_BASE_URL:string,ANTHROPIC_AUTH_TOKEN:string,ANTHROPIC_MODEL?:string} | null}
 */
export function resolveProviderEnv(id) {
  if (!id || id === BUILTIN_ID) return null
  const p = loadProviders().find((x) => x.id === id)
  if (!p) return null
  // Keyless (loopback) provider: the SDK still needs a non-empty token, or it
  // falls back to the host's Claude login against the localhost URL. Local
  // servers (LM Studio / llama.cpp) accept any bearer value.
  const env = { ANTHROPIC_BASE_URL: p.baseUrl, ANTHROPIC_AUTH_TOKEN: p.key || 'thinkpool-local' }
  if (p.model) env.ANTHROPIC_MODEL = p.model
  return env
}

/**
 * A Claude lane bound to a registered provider id whose entry is gone (deleted, or the
 * registry is unreadable) must NOT run. resolveProviderEnv() returns null for it, and a
 * null env means "the default Claude path": the host's own Claude subscription login.
 * Falling back there silently moved BYOK work onto the owner's plan. Callers check this
 * first and refuse with providerMissingReason() instead.
 * @param {string|null|undefined} id
 */
export function providerMissing(id) {
  if (!id || id === BUILTIN_ID) return false
  return !loadProviders().some((p) => p?.id === id)
}

export function providerMissingReason(id) {
  return `This terminal's model provider (${String(id).slice(0, 8)}…) is no longer set up on the host, so the agent was not started. thinkpool does not fall back to the host's Claude login. Switch this terminal's provider, or add the provider again on the host.`
}

/**
 * The ONE model id a lane actually runs on — used for BOTH the display label and the
 * SDK's `model` option, which is the whole point: they drifted, and the SDK option
 * silently OVERRIDES the ANTHROPIC_MODEL env resolveProviderEnv() supplies.
 *
 * The bug this closes: a new lane inherits the focused lane's model (client-side), so
 * opening a GLM lane while on Fable sent `model: 'claude-fable-5'` to
 * https://api.z.ai/api/anthropic → `API Error: 400 [1211][Unknown Model]`, while the
 * chip truthfully read `glm-4.6`. Label and wire disagreed; the wire lost.
 *
 * Rules (custom = any registered, non-built-in provider):
 *   • built-in anthropic / no provider → passthrough, unchanged. Default path is sacred.
 *   • custom + model equals the configured model  → honour it.
 *   • custom + model is a Claude id (claudeish)   → DROP it. It leaked across a provider
 *       boundary and the endpoint cannot serve it. Fall back to the configured model, or
 *       to undefined (no `model` option → the env / endpoint default decides).
 *   • custom + explicit non-Claude model (glm-4.5, deepseek-…) → honour it. This is a
 *       deliberate pick (/model, spawn_terminal({provider, model})), not an inheritance leak.
 *
 * NEVER returns an inherited Claude id on a custom provider — that is the invariant.
 * Pure: `configuredModel` is passed in (not read from disk) so it is directly testable.
 *
 * @param {{provider?:string|null, model?:string|null, configuredModel?:string|null}} a
 * @returns {string|undefined}  the model to send; undefined → omit the SDK `model` option
 */
export function effectiveLaneModel({ provider, model, configuredModel } = {}) {
  if (!provider || provider === BUILTIN_ID) return model || undefined
  if (model && model === configuredModel) return model
  if (model && !claudeish(model)) return model
  return configuredModel || undefined
}


/**
 * An agent-opened Claude lane bound to a custom provider must have a model
 * target. A model-less key plus no explicit (or inheritable non-Claude) model
 * would otherwise start with no target. Return a clear refusal, or null when
 * the lane is safe to open.
 */
export function claudeProviderTargetRefusal({ provider, model } = {}) {
  if (!provider || provider === BUILTIN_ID) return null
  const row = loadProviders().find((p) => p?.id === provider)
  if (!row) return null
  const target = effectiveLaneModel({ provider, model, configuredModel: row.model || null })
  if (target) return null
  const label = resolveProviderLabel({ provider: row.provider, baseUrl: row.baseUrl }) || row.name || String(provider).slice(0, 8)
  return `Provider “${label}” has no model configured. Add a model to this key on the bridge, or pass an explicit model. No terminal was opened.`
}
