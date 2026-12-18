import fs from 'node:fs'
import path from 'node:path'

const IMAGE_MEDIA_TYPE = /^image\/[a-z0-9.+-]+$/i
const SAFE_ID_PREFIX = /^[a-zA-Z0-9_-]{1,8}$/

export const safeRoomFileName = (name) => String(name || 'file').replace(/[^a-zA-Z0-9._-]/g, '_').slice(-80)

/**
 * Rebuild the deterministic room-upload path from bridge-owned facts.
 * `hostPath` is intentionally ignored: it is display metadata supplied by a
 * browser and must never grant Codex access to an arbitrary host file.
 */
export function canonicalRoomFilePath(file, { updir } = {}) {
  if (!file || !updir) return null
  const idPrefix = String(file.id || '').slice(0, 8)
  if (!SAFE_ID_PREFIX.test(idPrefix)) return null
  const root = path.resolve(String(updir))
  const candidate = path.resolve(root, `${idPrefix}-${safeRoomFileName(file.name)}`)
  return candidate.startsWith(root + path.sep) ? candidate : null
}

export function nativeImageCandidates(files, { updir } = {}) {
  if (!Array.isArray(files)) return []
  const seen = new Set()
  const candidates = []
  for (const file of files) {
    if (!IMAGE_MEDIA_TYPE.test(String(file?.mediaType || ''))) continue
    const candidate = canonicalRoomFilePath(file, { updir })
    if (!candidate || seen.has(candidate)) continue
    seen.add(candidate)
    candidates.push(candidate)
  }
  return candidates
}

const fileReady = async (filePath) => {
  try { return (await fs.promises.stat(filePath)).isFile() }
  catch { return false }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * `file-put` and `code-turn` are separate realtime broadcasts, so the turn can
 * arrive while the signed download is still in flight. Wait briefly for only
 * canonical image paths; timed-out images stay in the text prompt as ordinary
 * quoted paths instead of failing or delaying the turn indefinitely.
 */
export async function waitForNativeImages(files, {
  updir,
  timeoutMs = 2000,
  pollMs = 40,
  isReady = fileReady,
  sleep = delay,
  now = Date.now,
} = {}) {
  const candidates = nativeImageCandidates(files, { updir })
  if (!candidates.length) return []
  const ready = new Set()
  const deadline = now() + Math.max(0, timeoutMs)
  while (true) {
    const checks = await Promise.all(candidates.map(async (candidate) => [candidate, await isReady(candidate)]))
    for (const [candidate, exists] of checks) if (exists) ready.add(candidate)
    if (ready.size === candidates.length || now() >= deadline) break
    await sleep(Math.min(Math.max(1, pollMs), Math.max(1, deadline - now())))
  }
  return candidates.filter((candidate) => ready.has(candidate))
}
