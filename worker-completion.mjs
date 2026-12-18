// A Cascade may deliberately open more than one Plus-width wave while its owner
// is busy. Keep enough durable handbacks to preserve the next bounded wave,
// rather than silently dropping the seventh completion.
export const WORKER_COMPLETION_CAP = 24
export const CASCADE_KEY_CAP = 80
export const CASCADE_TASK_CAP = 120
export const CASCADE_DEPENDENCY_CAP = 16
export const CASCADE_WAVE_TASK_CAP = 24

const clean = (value, cap = 160) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, cap)
const cleanSummary = (value) => clean(value, 280)
  .replace(/(?:[A-Za-z0-9._-]+[\\/]){1,}[A-Za-z0-9._-]+/g, '[path redacted]')
const key = (value, cap) => {
  const text = clean(value, cap)
  return /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(text) ? text : null
}
const SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/
const WORKTREE_STATES = new Set(['clean', 'dirty', 'unavailable'])

// Cascade metadata is intentionally a tiny execution contract. It gives the
// bridge enough information to wake an owner at a real wave boundary without
// copying task text, paths, or a conductor transcript into durable state.
export function normalizeCascadeMetadata(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const cascadeId = key(value.cascadeId, CASCADE_KEY_CAP)
  const taskKey = key(value.taskKey, CASCADE_TASK_CAP)
  const waveId = key(value.waveId, CASCADE_KEY_CAP)
  const wakePolicy = value.wakePolicy === 'wave' ? 'wave' : value.wakePolicy === 'immediate' ? 'immediate' : null
  if (!cascadeId || !taskKey || !waveId || !wakePolicy) return null
  const dependencyKeys = [...new Set((Array.isArray(value.dependencyKeys) ? value.dependencyKeys : [])
    .map((item) => key(item, CASCADE_TASK_CAP)).filter(Boolean))].slice(0, CASCADE_DEPENDENCY_CAP)
  const expectedTaskKeys = [...new Set((Array.isArray(value.expectedTaskKeys) ? value.expectedTaskKeys : [])
    .map((item) => key(item, CASCADE_TASK_CAP)).filter(Boolean))].slice(0, CASCADE_WAVE_TASK_CAP)
  // A wave declaration must include its own task. This prevents an incomplete
  // or malformed declaration from becoming an always-ready empty barrier.
  if (wakePolicy === 'wave' && (!expectedTaskKeys.length || !expectedTaskKeys.includes(taskKey))) return null
  return { cascadeId, taskKey, waveId, dependencyKeys, expectedTaskKeys, wakePolicy }
}

function gitFacts(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const worktreeState = WORKTREE_STATES.has(value.worktreeState) ? value.worktreeState : null
  if (!worktreeState) return null
  const facts = { worktreeState }
  const headSha = String(value.headSha || '').trim().toLowerCase()
  if (SHA.test(headSha)) facts.headSha = headSha
  if (typeof value.headChanged === 'boolean') facts.headChanged = value.headChanged
  if (Number.isSafeInteger(value.changedFileCount) && value.changedFileCount >= 0 && value.changedFileCount <= 100_000) facts.changedFileCount = value.changedFileCount
  return facts
}

export function workerCompletionRecord({
  workerId,
  workerName,
  turnRev,
  subtype,
  cascade,
  resultSummary,
  git,
} = {}) {
  const id = clean(workerId, 80)
  const rev = Math.max(0, Number(turnRev) || 0)
  if (!id || !rev) return null
  const record = {
    workerId: id,
    workerRef: id.slice(0, 8),
    workerName: clean(workerName, 80) || null,
    turnRev: rev,
    outcome: subtype && subtype !== 'success' ? clean(subtype, 40) : 'completed',
  }
  const meta = normalizeCascadeMetadata(cascade)
  if (meta) record.cascade = meta
  const summary = cleanSummary(resultSummary)
  if (summary) record.resultSummary = summary
  const safeGit = gitFacts(git)
  if (safeGit) record.git = safeGit
  return record
}

// Pick one dispatchable bounded handback. Immediate and legacy workers preserve
// today's behavior. A wave does not wake until every declared task key has a
// durable completion, then all of its members travel in exactly one batch.
export function selectWorkerCompletionBatch(pending) {
  const queue = (Array.isArray(pending) ? pending : [])
    .filter((item) => item?.workerId && Number(item?.turnRev) > 0)
    .slice(-WORKER_COMPLETION_CAP)
  const immediate = queue.filter((item) => item?.collected !== true && item?.cascade?.wakePolicy !== 'wave')
  if (immediate.length) return immediate
  const seen = new Set()
  for (const item of queue) {
    const meta = normalizeCascadeMetadata(item?.cascade)
    if (!meta || meta.wakePolicy !== 'wave') continue
    const group = `${meta.cascadeId}:${meta.waveId}`
    if (seen.has(group)) continue
    seen.add(group)
    const members = queue.filter((candidate) => candidate?.cascade?.cascadeId === meta.cascadeId && candidate?.cascade?.waveId === meta.waveId)
    const completedKeys = new Set(members.map((member) => member?.cascade?.taskKey).filter(Boolean))
    if (meta.expectedTaskKeys.every((taskKey) => completedKeys.has(taskKey))) {
      const unread = members.filter((member) => member.collected !== true)
      if (unread.length) return unread
    }
  }
  return []
}

export function enqueueWorkerCompletion(pending, completion, cap = WORKER_COMPLETION_CAP) {
  const queue = (Array.isArray(pending) ? pending : [])
    .filter((item) => item?.workerId && Number(item?.turnRev) > 0)
  if (!completion?.workerId || Number(completion?.turnRev) <= 0) return queue.slice(-cap)
  const key = `${completion.workerId}:${completion.turnRev}`
  if (queue.some((item) => `${item.workerId}:${item.turnRev}` === key)) return queue.slice(-cap)
  return [...queue, completion].slice(-cap)
}

const completionKey = (item) => `${item.workerId}:${item.turnRev}`
const waveKey = (meta) => `${meta.cascadeId}:${meta.waveId}`

// Collected wave members stay as tiny barrier receipts until every declared
// member is present and collected. Without that receipt, manually reading one
// worker before its siblings finish would make the remaining wave incomplete
// forever. Immediate handbacks and fully collected waves compact at once.
function compactCollectedWorkerCompletions(pending) {
  const queue = (Array.isArray(pending) ? pending : [])
    .filter((item) => item?.workerId && Number(item?.turnRev) > 0)
  const waves = new Map()
  for (const item of queue) {
    const meta = normalizeCascadeMetadata(item.cascade)
    if (!meta || meta.wakePolicy !== 'wave') continue
    const group = waveKey(meta)
    if (!waves.has(group)) waves.set(group, [])
    waves.get(group).push({ item, meta })
  }
  const fullyCollected = new Set()
  for (const [group, members] of waves) {
    const completedKeys = new Set(members.map(({ meta }) => meta.taskKey))
    const barrierComplete = members.every(({ meta }) => meta.expectedTaskKeys.every((taskKey) => completedKeys.has(taskKey)))
    if (barrierComplete && members.every(({ item }) => item.collected === true)) fullyCollected.add(group)
  }
  return queue.filter((item) => {
    const meta = normalizeCascadeMetadata(item.cascade)
    if (!meta || meta.wakePolicy !== 'wave') return item.collected !== true
    return !fullyCollected.has(waveKey(meta))
  })
}

function markWorkerCompletionsCollected(pending, acknowledged) {
  const marked = (Array.isArray(pending) ? pending : [])
    .filter((item) => item?.workerId && Number(item?.turnRev) > 0)
    .map((item) => acknowledged.has(completionKey(item)) && item.collected !== true ? { ...item, collected: true } : item)
  return compactCollectedWorkerCompletions(marked)
}

export function acknowledgeWorkerCompletions(pending, inFlight) {
  const acknowledged = new Set((Array.isArray(inFlight) ? inFlight : [])
    .filter((item) => item?.workerId && Number(item?.turnRev) > 0)
    .map(completionKey))
  return markWorkerCompletionsCollected(pending, acknowledged)
}

export function acknowledgeWorkerCompletionRead(pending, workerId) {
  const id = String(workerId || '').trim()
  if (!id) return compactCollectedWorkerCompletions(pending)
  const acknowledged = new Set((Array.isArray(pending) ? pending : [])
    .filter((item) => item?.workerId === id && Number(item?.turnRev) > 0)
    .map(completionKey))
  return markWorkerCompletionsCollected(pending, acknowledged)
}

export function workerCompletionPrompt(pending) {
  const queue = (Array.isArray(pending) ? pending : [])
    .filter((item) => item?.workerId && Number(item?.turnRev) > 0 && item.collected !== true)
    .slice(-WORKER_COMPLETION_CAP)
  if (!queue.length) return ''
  const lanes = queue.map((item) => {
    const label = item.workerName ? `${item.workerName} (${item.workerRef || String(item.workerId).slice(0, 8)})` : (item.workerRef || String(item.workerId).slice(0, 8))
    const meta = normalizeCascadeMetadata(item.cascade)
    const shownDependencies = meta?.dependencyKeys?.slice(0, 3) || []
    const dependencyHint = shownDependencies.length
      ? `; after=${shownDependencies.map((dependency) => clean(dependency, 40)).join(',')}${meta.dependencyKeys.length > shownDependencies.length ? `,+${meta.dependencyKeys.length - shownDependencies.length}` : ''}`
      : ''
    const cascade = meta
      ? ` [cascade: ${meta.cascadeId}/${meta.waveId}; task=${meta.taskKey}${dependencyHint}]`
      : ''
    const facts = item.git
      ? ` [git: ${item.git.worktreeState}${item.git.headSha ? `, ${item.git.headSha.slice(0, 8)}` : ''}${Number.isSafeInteger(item.git.changedFileCount) ? `, ${item.git.changedFileCount} changed` : ''}]`
      : ''
    const summary = item.resultSummary ? ` — ${item.resultSummary}` : ''
    return `- ${label}: ${item.outcome || 'completed'}${cascade}${facts}${summary}`
  }).join('\n')
  return `[thinkpool worker completion signal]
Your owned worker lane${queue.length === 1 ? ' has finished and is' : 's have finished and are'} idle:
${lanes}

Continue the current task now. Call read_terminal exactly once for each finished worker, requesting only the last 8 lines unless its compact handback needs slightly more, then verify and integrate its result. Leave each finished worker visible in Ensemble so a person can review it and dismiss it with the X. Do not call close_terminal merely because a worker finished. Do not wait for a person to prompt you.`
}
