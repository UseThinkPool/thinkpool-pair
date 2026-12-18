// Hermes exposes its model catalog only after `session/new`, which may take up
// to 30 seconds while the ACP process boots. The catalog is public metadata and
// identical for every room served by this Hermes profile, so keep the last
// validated copy at the host level. A live Hermes session always replaces it.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const MAX_MODELS = 1000
const MAX_BYTES = 512 * 1024
const MAX_FIELD = 512

// Other ACP runtimes with a session-published catalog (Antigravity) keep their
// own file under the same root, through the same normalizer and size limits.
const cachePath = (name = 'hermes') => (name === 'hermes' ? process.env.TP_HERMES_MODEL_CACHE : process.env[`TP_${name.toUpperCase()}_MODEL_CACHE`])
  || path.join(process.env.TP_PAIR_ROOT || path.join(os.homedir(), '.thinkpool-pair'), `${name}-models.json`)

export function normalizeHermesModelCache(models) {
  if (!Array.isArray(models)) return []
  const seen = new Set()
  const normalized = []
  for (const raw of models.slice(0, MAX_MODELS)) {
    const value = String(raw?.value || '').trim().slice(0, MAX_FIELD)
    if (!value || seen.has(value)) continue
    seen.add(value)
    normalized.push({
      value,
      displayName: String(raw?.displayName || value).trim().slice(0, MAX_FIELD) || value,
      description: String(raw?.description || '').trim().slice(0, MAX_FIELD),
    })
  }
  return normalized
}

export function loadHermesModelCache(name = 'hermes') {
  try {
    const file = cachePath(name)
    if ((Number(fs.statSync(file).size) || 0) > MAX_BYTES) return []
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return normalizeHermesModelCache(parsed?.models)
  } catch { return [] }
}

export function saveHermesModelCache(models, name = 'hermes') {
  const normalized = normalizeHermesModelCache(models)
  if (!normalized.length) return []
  try {
    const file = cachePath(name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(temp, JSON.stringify({ savedAt: Date.now(), models: normalized }), { mode: 0o600 })
    fs.renameSync(temp, file)
  } catch { /* cache is opportunistic; live discovery remains the fallback */ }
  return normalized
}
