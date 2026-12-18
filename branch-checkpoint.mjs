import { normalizeLaneWorkSnapshot } from './lane-work-snapshot.mjs'

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/
const SHA = /^[a-f0-9]{40}$/

function cleanId(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  return ID.test(text) ? text : null
}

function cleanSha(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return SHA.test(text) ? text : null
}

// Trust only the bridge's own persisted result event. The browser's displayed
// fields are an assertion to compare, never a source of branch authority.
export function resolveBranchCheckpoint({ parentTerminalId, resultCid, sourceSha, log = [] } = {}) {
  const parent = cleanId(parentTerminalId)
  const cid = cleanId(resultCid)
  const sha = cleanSha(sourceSha)
  if (!parent || !cid || !sha) return { ok: false, reason: 'The branch checkpoint is incomplete.' }
  const event = Array.isArray(log) ? log.find((candidate) => candidate?.kind === 'result' && candidate?.cid === cid) : null
  const work = normalizeLaneWorkSnapshot(event?.work)
  if (!event || !work || work.terminalId !== parent) return { ok: false, reason: 'That work checkpoint is no longer provable.' }
  if (work.git.worktreeState !== 'clean' || !work.git.headSha) return { ok: false, reason: 'That work checkpoint was not clean.' }
  if (work.git.headSha !== sha) return { ok: false, reason: 'The displayed source commit does not match the checkpoint.' }
  return { ok: true, checkpoint: { parentTerminalId: parent, resultCid: cid, sourceSha: sha, turnRev: work.turnRev } }
}

export function branchContextFromResult(event) {
  const text = Array.isArray(event?.blocks)
    ? event.blocks.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text.trim()).filter(Boolean).join('\n\n')
    : typeof event?.text === 'string' ? event.text.trim() : ''
  return text.slice(0, 12_000)
}

// Pins the intentional semantic difference for callers and tests.
export const LANE_FORK_COMPARISON = Object.freeze({
  side: Object.freeze({ cwd: 'shared-parent', context: 'latest-bounded', lineage: 'mutable-parent' }),
  branch: Object.freeze({ cwd: 'isolated-managed-worktree', context: 'exact-result-only', lineage: 'immutable-checkpoint' }),
})
