// Antigravity (`agy`) sign-in for bridge lanes.
//
// Two supported routes, both owned by the host:
//   1. A Gemini API key the host stored in ~/.thinkpool-pair/antigravity-gemini-key
//      (0600). The bridge passes it ONLY to the agy child as GEMINI_API_KEY and
//      selects ACP auth method `gemini-api-key`. Pay-per-token; may be shared with
//      the host's authorized room partners like any API key.
//   2. The host's own `agy login` (Google account), preferred when present. The
//      bridge never reads, copies or forwards that login. It asks agy to use it
//      (ACP `authenticate` with `oauth-personal`) only after `agy login --status`
//      confirmed a stored sign-in; without one that call starts an interactive
//      browser flow (observed 2026-12-16: it blocks until timeout) on a host
//      nobody is sitting at.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const SECRET_ENV = /(?:TOKEN|SECRET|PASSWORD|PRIVATE_KEY|API_KEY|ACCESS_KEY|SERVICE_KEY|CREDENTIAL|AUTHORIZATION|_KEY$)/i
const KEY_SHAPE = /^[A-Za-z0-9._-]{20,200}$/

export const antigravityKeyPath = (env = process.env) => env.TP_ANTIGRAVITY_KEY_FILE
  || path.join(env.TP_PAIR_ROOT || path.join(os.homedir(), '.thinkpool-pair'), 'antigravity-gemini-key')

// Returns the stored key or null. A malformed file is treated as absent, never sent.
export function readAntigravityApiKey({ env = process.env, readFile = fs.readFileSync } = {}) {
  try {
    const value = String(readFile(antigravityKeyPath(env), 'utf8')).trim()
    return KEY_SHAPE.test(value) ? value : null
  } catch { return null }
}

export function writeAntigravityApiKey(value, { env = process.env } = {}) {
  const key = String(value || '').trim()
  if (!KEY_SHAPE.test(key)) throw new Error('That does not look like a Gemini API key')
  const file = antigravityKeyPath(env)
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temp, `${key}\n`, { mode: 0o600 })
  fs.renameSync(temp, file)
  return file
}

// The agy child gets the host environment minus every secret-shaped variable
// (Anthropic/OpenAI/Supabase keys never reach a Gemini process), plus exactly the
// one stored Gemini key when present.
export function antigravityChildEnv(env = {}, apiKey = null) {
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) => !SECRET_ENV.test(key)))
  return apiKey ? { ...clean, GEMINI_API_KEY: apiKey } : clean
}

// Pick the ACP auth call for this boot. The host's own Google login wins when
// `agy login --status` confirmed it (agy's ACP mode still needs an explicit
// oauth-personal authenticate to use it); else the stored API key; else none.
// oauth-personal is NEVER selected without a confirmed login: it would start an
// interactive browser sign-in on an unattended host.
export function antigravityAuthMethod({ authMethods = [], apiKey = null, signedIn = false } = {}) {
  const ids = new Set((Array.isArray(authMethods) ? authMethods : []).map((item) => item?.id))
  if (signedIn && ids.has('oauth-personal')) return 'oauth-personal'
  return apiKey && ids.has('gemini-api-key') ? 'gemini-api-key' : null
}

export const ANTIGRAVITY_SIGN_IN_REQUIRED = 'Antigravity is not signed in on the bridge host. Sign in there with `agy login` (Google account), or store a Gemini API key with `thinkpool-pair antigravity-key`.'

export const isAuthRequiredError = (error) => /authentication required|not authenticated|unauthenticated|login required/i.test(String(error?.message || error || ''))
