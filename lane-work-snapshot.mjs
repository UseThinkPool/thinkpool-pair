import { execFileSync } from 'node:child_process'

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/
const SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/
const RUNTIMES = new Set(['claude', 'codex', 'hermes'])
const MODES = new Set(['default', 'acceptEdits', 'plan', 'review', 'bypassPermissions'])
const ROLES = new Set(['main', 'worker', 'side', 'flow-builder', 'flow-reviewer', 'scheduled'])
const WORKTREE_STATES = new Set(['clean', 'dirty', 'unavailable'])
const PRIVATE_TEXT = /(?:\r|\n|(?:^|[\\/])(?:Users|home|private|tmp|var|workspace)(?:[\\/]|$)|\.thinkpool[\\/]|(?:api[_-]?key|authorization|bearer|password|secret)\b)/i
const MAX_CHANGED_FILES = 100_000

function cleanIdentifier(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return IDENTIFIER.test(text) ? text : null
}

function cleanLabel(value, max = 120) {
  if (typeof value !== 'string') return null
  const text = value.replace(/\s+/g, ' ').trim()
  if (!text || text.length > max || PRIVATE_TEXT.test(text)) return null
  return text
}

function cleanSha(value) {
  if (typeof value !== 'string') return null
  const sha = value.trim().toLowerCase()
  return SHA.test(sha) ? sha : null
}

function laneRole(entry = {}) {
  if (entry.flowRole === 'reviewer' || entry.sliceType === 'review') return 'flow-reviewer'
  if (entry.flowSessionId || entry.flowTaskKey || entry.flowRole === 'builder') return 'flow-builder'
  if (entry.scheduleRunId) return 'scheduled'
  if (entry.sideParent) return 'side'
  if (entry.spawnedBy) return 'worker'
  return 'main'
}

function nulSeparatedSet(value) {
  return new Set(String(value || '').split('\0').filter(Boolean))
}

function readChangedFileCount(cwd, baselineSha, run) {
  try {
    const tracked = run('git', ['-C', cwd, 'diff', '--name-only', '-z', '--no-renames', baselineSha, '--'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const untracked = run('git', ['-C', cwd, 'ls-files', '--others', '--exclude-standard', '-z'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const paths = nulSeparatedSet(tracked)
    for (const file of nulSeparatedSet(untracked)) paths.add(file)
    return Math.min(paths.size, MAX_CHANGED_FILES)
  } catch {
    return null
  }
}

function readHeadSubject(cwd, headSha, run) {
  try {
    return cleanLabel(run('git', ['-C', cwd, 'log', '-1', '--format=%s', headSha], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }))
  } catch {
    return null
  }
}

export function readLaneWorkGit(cwd, run = execFileSync, baseline = null) {
  if (typeof cwd !== 'string' || !cwd.trim()) return { worktreeState: 'unavailable' }
  let headSha = null
  try {
    headSha = cleanSha(run('git', ['-C', cwd, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }))
  } catch {
    return { worktreeState: 'unavailable' }
  }
  try {
    const status = run('git', ['-C', cwd, 'status', '--porcelain=v1', '--untracked-files=all'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const facts = {
      ...(headSha ? { headSha } : {}),
      worktreeState: String(status || '').trim() ? 'dirty' : 'clean',
    }
    const baselineSha = baseline?.worktreeState === 'clean' ? cleanSha(baseline?.headSha) : null
    if (baselineSha) {
      if (headSha) {
        facts.headChanged = headSha !== baselineSha
        if (facts.headChanged) {
          const headSubject = readHeadSubject(cwd, headSha, run)
          if (headSubject) facts.headSubject = headSubject
        }
      }
      const changedFileCount = readChangedFileCount(cwd, baselineSha, run)
      if (changedFileCount !== null) facts.changedFileCount = changedFileCount
    }
    return facts
  } catch {
    return {
      ...(headSha ? { headSha } : {}),
      worktreeState: 'unavailable',
    }
  }
}

export function normalizeLaneWorkSnapshot(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || ![1, 2].includes(input.version)) return null
  const terminalId = cleanIdentifier(input.terminalId)
  const turnRev = Number.isSafeInteger(input.turnRev) && input.turnRev > 0 ? input.turnRev : null
  const capturedAt = typeof input.capturedAt === 'string' && Number.isFinite(Date.parse(input.capturedAt))
    ? new Date(input.capturedAt).toISOString()
    : null
  const rawIdentity = input.identity
  const runtime = RUNTIMES.has(rawIdentity?.runtime) ? rawIdentity.runtime : null
  const role = ROLES.has(rawIdentity?.laneRole) ? rawIdentity.laneRole : null
  const worktreeState = WORKTREE_STATES.has(input.git?.worktreeState) ? input.git.worktreeState : null
  if (!terminalId || !turnRev || !capturedAt || !runtime || !role || !worktreeState) return null

  const identity = { runtime, laneRole: role }
  const model = cleanLabel(rawIdentity.model)
  const mode = MODES.has(rawIdentity.mode) ? rawIdentity.mode : null
  const parentTerminalId = cleanIdentifier(rawIdentity.parentTerminalId)
  const flowId = cleanIdentifier(rawIdentity.flowId)
  const flowTaskKey = cleanIdentifier(rawIdentity.flowTaskKey)
  if (model) identity.model = model
  if (mode) identity.mode = mode
  if (parentTerminalId) identity.parentTerminalId = parentTerminalId
  if (flowId) identity.flowId = flowId
  if (flowTaskKey) identity.flowTaskKey = flowTaskKey

  const git = { worktreeState }
  const headSha = cleanSha(input.git?.headSha)
  const headChanged = typeof input.git?.headChanged === 'boolean' ? input.git.headChanged : null
  const headSubject = headChanged === true ? cleanLabel(input.git?.headSubject) : null
  const changedFileCount = Number.isSafeInteger(input.git?.changedFileCount) &&
    input.git.changedFileCount >= 0 &&
    input.git.changedFileCount <= MAX_CHANGED_FILES
    ? input.git.changedFileCount
    : null
  if (headSha) git.headSha = headSha
  if (headChanged !== null) git.headChanged = headChanged
  if (headSubject) git.headSubject = headSubject
  if (changedFileCount !== null) git.changedFileCount = changedFileCount
  return { version: input.version, terminalId, turnRev, capturedAt, identity, git }
}

export function buildLaneWorkSnapshot(entry, { now = Date.now(), gitFacts } = {}) {
  const parentTerminalId = entry?.sideParent
    || (typeof entry?.spawnedBy === 'string' && !entry.spawnedBy.startsWith('flow:') ? entry.spawnedBy : null)
  const identity = {
    runtime: entry?.runtime,
    model: entry?.model,
    mode: entry?.mode,
    laneRole: laneRole(entry),
    parentTerminalId,
    flowId: entry?.flowSessionId,
    flowTaskKey: entry?.flowTaskKey,
  }
  return normalizeLaneWorkSnapshot({
    version: 2,
    terminalId: entry?.id,
    turnRev: Number(entry?._turnRev),
    capturedAt: new Date(now).toISOString(),
    identity,
    git: gitFacts || readLaneWorkGit(entry?.cwd, execFileSync, entry?._turnGitStart),
  })
}

// Completion handbacks need Git facts, never the snapshot's terminal identity or
// a worktree path. Re-normalize at the boundary so a future snapshot expansion
// cannot accidentally make durable owner records broader than this contract.
export function workerCompletionGitFacts(snapshot) {
  const normalized = normalizeLaneWorkSnapshot(snapshot)
  if (!normalized) return null
  return { ...normalized.git }
}
