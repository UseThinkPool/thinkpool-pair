import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const CODEX_HOST_RELINK_MESSAGE = 'host link missing; relinked from app bundle; retrying'
let repairSequence = 0

export function codexHostCandidatePaths({
  home = os.homedir(),
  hostLinkPath,
  bundleHostPath,
} = {}) {
  return {
    hostLinkPath: hostLinkPath || path.join(home, 'node_modules', '.bin', 'codex-code-mode-host'),
    bundleHostPath: bundleHostPath || '/Applications/ChatGPT.app/Contents/Resources/codex-code-mode-host',
  }
}

function pathEntryExists(target, fsImpl) {
  try {
    fsImpl.lstatSync(target)
    return true
  } catch {
    return false
  }
}

export function codexHostRepairCommand(options = {}) {
  const candidates = codexHostCandidatePaths(options)
  return `ln -sfn ${candidates.bundleHostPath} ${candidates.hostLinkPath}`
}

export function missingCodexHostError(options = {}, cause) {
  const candidates = codexHostCandidatePaths(options)
  const error = new Error([
    'Codex failed to start and the ChatGPT.app host shim is unavailable.',
    `Host link: ${candidates.hostLinkPath}`,
    `App bundle host: ${candidates.bundleHostPath}`,
    `Repair with: ${codexHostRepairCommand(candidates)}`,
    ...(cause?.message ? [`Original failure: ${cause.message}`] : []),
  ].join('\n'))
  error.code = 'TP_CODEX_HOST_MISSING'
  error.cause = cause
  return error
}

export function diagnoseMissingCodexHostAfterFailure({ fsImpl = fs, ...options } = {}, cause) {
  const candidates = codexHostCandidatePaths(options)
  if (pathEntryExists(candidates.hostLinkPath, fsImpl) || pathEntryExists(candidates.bundleHostPath, fsImpl)) return null
  return missingCodexHostError(candidates, cause)
}

/**
 * Inspect the two Codex host candidates only after a launch failure. A present
 * home entry is authoritative, even when the app bundle is absent, so native
 * Linux and independently-installed Codex hosts remain untouched.
 */
export function healCodexHostLinkAfterFailure({
  fsImpl = fs,
  log = (line) => process.stderr.write(`${line}\n`),
  ...pathOptions
} = {}, cause) {
  const candidates = codexHostCandidatePaths(pathOptions)
  if (pathEntryExists(candidates.hostLinkPath, fsImpl)) {
    return { healed: false, ...candidates }
  }
  if (!pathEntryExists(candidates.bundleHostPath, fsImpl)) {
    throw missingCodexHostError(candidates, cause)
  }

  fsImpl.mkdirSync(path.dirname(candidates.hostLinkPath), { recursive: true })
  const temporaryLink = `${candidates.hostLinkPath}.thinkpool-${process.pid}-${repairSequence++}`
  try {
    fsImpl.symlinkSync(candidates.bundleHostPath, temporaryLink)
    fsImpl.renameSync(temporaryLink, candidates.hostLinkPath)
  } finally {
    try { fsImpl.unlinkSync(temporaryLink) } catch { /* renamed or never created */ }
  }
  log?.(CODEX_HOST_RELINK_MESSAGE)
  return { healed: true, ...candidates }
}

export const CODEX_HOST_REPAIR_FAILED_PREFIX = 'host link could not be repaired'

/**
 * Retry one failed Codex launch only when the missing app-host link was healed.
 *
 * The repair itself is best-effort: on this host ~/node_modules/.bin was root-owned,
 * so symlinkSync threw EACCES and that EACCES REPLACED the launch's real error. The
 * missing-thread recovery (interrupted-resume.mjs keys on "no rollout found") never
 * saw its message, and every Codex launch failure read as a permissions error
 * (Max 2026-09-30). A failed repair now logs one line with the manual command and
 * rethrows the ORIGINAL error. Only the both-candidates-missing diagnosis
 * (TP_CODEX_HOST_MISSING) still replaces it, because that one is the real cause.
 */
export async function retryCodexSpawnAfterHostHeal(attempt, options = {}) {
  try {
    return await attempt()
  } catch (error) {
    if (typeof options.shouldHeal === 'function' && !options.shouldHeal(error)) throw error
    let repair
    try {
      repair = healCodexHostLinkAfterFailure(options, error)
    } catch (repairError) {
      if (repairError?.code === 'TP_CODEX_HOST_MISSING') throw repairError
      const reason = String(repairError?.code || repairError?.message || repairError || 'unknown').split('\n')[0]
      try { options.log?.(`${CODEX_HOST_REPAIR_FAILED_PREFIX} (${reason}); repair by hand: ${codexHostRepairCommand(options)}`) } catch { /* logging is optional */ }
      throw error
    }
    if (!repair.healed) throw error
    return attempt()
  }
}

/**
 * Raw PTYs cannot safely replay arbitrary interactive input. Repair the known
 * ChatGPT.app state immediately before their first launch, but leave hosts with
 * neither candidate alone until a real launch failure supplies evidence.
 */
export function prepareCodexHostLinkBeforeRawSpawn({ fsImpl = fs, ...options } = {}) {
  const candidates = codexHostCandidatePaths(options)
  if (pathEntryExists(candidates.hostLinkPath, fsImpl) || !pathEntryExists(candidates.bundleHostPath, fsImpl)) {
    return { healed: false, ...candidates }
  }
  return healCodexHostLinkAfterFailure({ fsImpl, ...options })
}
