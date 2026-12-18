/* supabase-key.mjs — resolve the bridge's client-safe Supabase key at RUNTIME.

   THE PROBLEM THIS SOLVES (docs/specs/2026-07-10-supabase-key-migration.md §5.1)

   `bridge.mjs` used to carry the legacy anon key as a string literal:

       const SUPABASE_ANON = process.env.TP_SUPABASE_ANON || 'eyJhbGci…'

   and 224 published `thinkpool-pair` versions shipped with it. The comment above
   it said "safe to embed" — true about CONFIDENTIALITY (the web bundle ships the
   same value), silent about LIFECYCLE. Disable that key in the Supabase dashboard
   and every installed bridge, on every user's laptop, dies at the same instant —
   and no server-side change repairs it, because Vercel env vars do not reach a
   program running on someone else's machine. It is the one failure in the repo
   our deploy pipeline cannot fix.

   THE FIX. The key becomes a value the SERVER controls. The bridge asks
   thinkpool.io for it at boot, caches it on disk, and keeps the literal only as
   a last resort. A rotation then repairs itself for bridges that never update.

   RESOLUTION ORDER — each step exists for a reason:

     1 env        TP_SUPABASE_ANON — the operator's explicit override. Always wins.
     2 cache      A fresh (< TTL) on-disk record. Keeps boot fast and works offline.
     3 network    GET {WEB_BASE}/api/config. The rotation-repair path.
     4 stale      An expired cache beats the literal: it is strictly newer.
     5 baked      The legacy literal. First-ever boot with no network. Never fails.

   TWO INVARIANTS, both tested in supabase-key.test.mjs:

     · A service-shaped key is NEVER adopted, from any source. The network is an
       input we do not control; a compromised or misconfigured config surface
       must not be able to hand a user's laptop an RLS-bypassing client.
     · No key material is ever logged. We log the SOURCE and the SHAPE. (C16.) */

import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { classifyKey, isClientSafeKey } from './key-shape.mjs'

export { classifyKey, isClientSafeKey }

/* The legacy anon key. Public by design (the web bundle ships it), but now a
   FALLBACK rather than the source of truth. Do not add new readers. */
export const BAKED_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiIsImlzcyI6InN1cGFiYXNlIiwiaWF0IjoxNzk1ODA5Mjk2LCJleHAiOjE5NTM0ODkyOTZ9.vXchsmkCQPlpEgfD4PvHq4epRH8L9nYF9tvPz3mpzYc'

export const DEFAULT_SUPABASE_URL = 'https://db.thinkpool.io'
export const DEFAULT_WEB_BASE = 'https://thinkpool.io'

const CACHE_FILE = path.join(os.homedir(), '.thinkpool-pair', 'supabase-key.json')
const CACHE_TTL_MS = 6 * 60 * 60 * 1000 // 6h — a rotation reaches a rebooting bridge same-day
const FETCH_TIMEOUT_MS = 2000            // boot latency budget; the literal is right there

// ── the on-disk cache ──────────────────────────────────────────────────────
// Sits beside auth.json / dirs.json / served.json in ~/.thinkpool-pair.
// Contains no secret (a publishable key), so no chmod dance — unlike auth.json.
export function readCacheFile() {
  try {
    const rec = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'))
    if (!rec || typeof rec.key !== 'string' || typeof rec.url !== 'string') return null
    return { key: rec.key, url: rec.url, at: Number(rec.at) || 0 }
  } catch { return null }
}

export function writeCacheFile(rec) {
  // Atomic, for the same reason auth-store.mjs is: a kill mid-write must never
  // leave a truncated file that reads as "no cache" — or worse, as half a key.
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true })
    const tmp = `${CACHE_FILE}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(rec))
    fs.renameSync(tmp, CACHE_FILE)
  } catch { /* a cache we cannot write is a cache we do without */ }
}

// ── the network step ───────────────────────────────────────────────────────
// Returns a validated client-safe key, or null. NEVER throws: a bridge must
// boot on a train. Never logs the value.
async function fetchConfigKey({ webBase, supabaseUrl, fetchImpl, timeoutMs, log }) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const r = await fetchImpl(`${webBase}/api/config`, {
      signal: ac.signal,
      headers: { accept: 'application/json' },
    })
    if (!r || !r.ok) { log(`config: HTTP ${r?.status ?? '?'} — keeping current key`); return null }

    // Until this endpoint is deployed, the SPA catch-all answers /api/config with
    // 200 + index.html. That must read as "no config", not as a network outage —
    // every bridge in the wild takes this path on the day before the deploy.
    let body
    try { body = await r.json() }
    catch { log('config: response was not JSON (endpoint not deployed?) — keeping current key'); return null }

    const key = body?.supabaseAnonKey

    // The served key must be for OUR project. A config surface pointing at a
    // different Supabase project would authenticate against the wrong database.
    if (body?.supabaseUrl && body.supabaseUrl !== supabaseUrl) {
      log('config: served a key for a different project — refused')
      return null
    }
    // The invariant. A service-shaped key from the network is never adopted.
    if (!isClientSafeKey(key)) {
      log(`config: served a ${classifyKey(key)} key — refused`)
      return null
    }
    return key
  } catch (e) {
    log(`config: unreachable (${e.name === 'AbortError' ? 'timeout' : 'network'}) — keeping current key`)
    return null
  } finally { clearTimeout(timer) }
}

// ── the resolver ───────────────────────────────────────────────────────────
/**
 * @returns {Promise<{key: string, source: 'env'|'cache'|'network'|'stale-cache'|'baked'}>}
 * @throws if TP_SUPABASE_ANON is set to something that is not client-safe.
 */
export async function resolveAnonKey(opts = {}) {
  const {
    env = process.env,
    supabaseUrl = env.TP_SUPABASE_URL || DEFAULT_SUPABASE_URL,
    webBase = env.TP_WEB_BASE || DEFAULT_WEB_BASE,
    fetchImpl = globalThis.fetch,
    readCache = readCacheFile,
    writeCache = writeCacheFile,
    now = Date.now,
    ttlMs = CACHE_TTL_MS,
    timeoutMs = FETCH_TIMEOUT_MS,
    log = () => {},
  } = opts

  // 1 · env — the operator said so. But an operator who exports a SECRET key
  //     here would silently run an RLS-bypassing bridge, so this one throws
  //     rather than falling through: a wrong explicit answer is worse than none.
  const fromEnv = String(env.TP_SUPABASE_ANON || '').trim()
  if (fromEnv) {
    if (!isClientSafeKey(fromEnv)) {
      throw new Error(
        `TP_SUPABASE_ANON is not a client-safe key (looks like: ${classifyKey(fromEnv)}). ` +
        'Use the project\'s publishable/anon key — never a secret or service_role key.',
      )
    }
    log('key: source=env')
    return { key: fromEnv, source: 'env' }
  }

  const cached = readCache()
  const cacheUsable = !!cached && cached.url === supabaseUrl && isClientSafeKey(cached.key)

  // 2 · a fresh cache — skip the network entirely
  if (cacheUsable && (now() - cached.at) < ttlMs) {
    log('key: source=cache')
    return { key: cached.key, source: 'cache' }
  }

  // 3 · the network — the whole point of this module
  const fetched = await fetchConfigKey({ webBase, supabaseUrl, fetchImpl, timeoutMs, log })
  if (fetched) {
    writeCache({ key: fetched, url: supabaseUrl, at: now() })
    log(`key: source=network shape=${classifyKey(fetched)}`)
    return { key: fetched, source: 'network' }
  }

  // 4 · a stale cache still beats the literal — it is strictly more recent
  if (cacheUsable) {
    log('key: source=stale-cache')
    return { key: cached.key, source: 'stale-cache' }
  }

  // 5 · the literal. Offline first boot. Always works, until the day it doesn't.
  log('key: source=baked')
  return { key: BAKED_ANON_KEY, source: 'baked' }
}
