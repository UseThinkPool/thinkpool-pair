// Flow review receipts are deliberately smaller than a review verdict. They cross
// from a private reviewer lane into a shared transcript, so this module only
// admits the evidence a pair can act on. Prompts, environment, paths, logs, and
// hidden reasoning never have a field in the public shape.

import { normalizeFlowScopeEvidence } from './scope-evidence.mjs'

export const FLOW_REVIEW_RECEIPT_KIND = 'flow-review-receipt'

const MAX_TASK_KEY = 120
const MAX_LINE = 180
const MAX_LINES = 4
const OUTCOMES = new Set(['pass', 'reject', 'held'])
const DIGEST = /^[a-f0-9]{64}$/
const SECRET_VALUE = /(?:sk[_-](?:proj[_-])?[a-z0-9_-]{8,}|gsk_[a-z0-9_-]{8,}|AIza[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9_-]{8,}|github_pat_[a-z0-9_]{20,}|glpat-[a-z0-9_-]{8,}|x(?:ox[baprsce]|app)-[a-z0-9_-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{16}|sbp_[a-z0-9_-]{20,}|sb_secret_[a-z0-9_-]{8,}|npm_[a-z0-9]{24,}|(?:sk|rk)_(?:live|test)_[a-z0-9]{8,}|whsec_[a-z0-9]{8,}|eyJ[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}|bearer\s+[a-z0-9._-]{8,}|hooks\.slack\.com\/services\/[a-z0-9/_-]{8,})/i
const SECRET_OR_PRIVATE = /(?:api[_ -]?key|access[_ -]?token|\btoken\s*[=:]|auth(?:orization)?|bearer\s+|secret|password|private[_ -]?key|system\s+prompt|raw\s+prompt|hidden\s+reasoning|chain[ -]of[ -]thought|\benv(?:ironment)?\b|\.env\b)/i
const HOST_PATH = /(?:^~[\\/]|^\.?[\\/]|(?:^|\s)\/[\w.-]+|[A-Za-z]:\\|\\\\|(?:^|[\\/])(?:Users|home|var|tmp|private|workspace)(?:[\\/]|$)|\.thinkpool[\\/])/i
const PATH_TRAVERSAL = /(?:^|[^a-z0-9.])\.\.(?:[\\/]|$)/i

function cleanText(value, max) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) return null
  if (/\r|\n/.test(value) || SECRET_VALUE.test(value) || SECRET_OR_PRIVATE.test(value) || HOST_PATH.test(value) || PATH_TRAVERSAL.test(value)) return null
  const text = value.replace(/\s+/g, ' ').trim()
  return text && text.length <= max ? text : null
}

function cleanLines(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const line of value) {
    const safe = cleanText(line, MAX_LINE)
    if (safe && !out.includes(safe)) out.push(safe)
    if (out.length === MAX_LINES) break
  }
  return out
}

function cleanTaskKey(value) {
  const taskKey = cleanText(value, MAX_TASK_KEY)
  if (!taskKey || !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(taskKey) || taskKey.includes('..')) return null
  return taskKey
}

function cleanSha(value) {
  if (typeof value !== 'string') return null
  const sha = value.trim().toLowerCase()
  return /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(sha) ? sha : null
}

function cleanRounds(value) {
  return Number.isInteger(value) && value >= 1 && value <= 99 ? value : null
}

function cleanDigest(value) {
  if (typeof value !== 'string') return null
  const digest = value.trim().toLowerCase()
  return DIGEST.test(digest) ? digest : null
}

// Build the only wire shape the renderer accepts. Optional fields are omitted
// rather than represented as null, making absence honest (notably deployment).
export function createFlowReviewReceipt(input = {}) {
  const taskKey = cleanTaskKey(input.taskKey)
  const outcome = typeof input.outcome === 'string' ? input.outcome.toLowerCase() : ''
  const rounds = cleanRounds(input.rounds)
  if (!taskKey || !OUTCOMES.has(outcome) || rounds == null) {
    throw new TypeError('Invalid flow review receipt identity')
  }

  const receipt = {
    kind: FLOW_REVIEW_RECEIPT_KIND,
    taskKey,
    outcome,
    rounds,
    checks: cleanLines(input.checks),
    reasons: cleanLines(input.reasons),
  }
  const candidateSha = cleanSha(input.candidateSha)
  const acceptanceDigest = cleanDigest(input.acceptanceDigest)
  const scope = normalizeFlowScopeEvidence(input.scope)
  // Presence, not truthiness, is intentional: deployments are never inferred
  // from a pass/reject outcome or from a candidate SHA.
  const deployment = Object.hasOwn(input, 'deployment') ? cleanText(input.deployment, MAX_LINE) : null
  if (candidateSha) receipt.candidateSha = candidateSha
  if (acceptanceDigest) receipt.acceptanceDigest = acceptanceDigest
  receipt.verified = Boolean(candidateSha && acceptanceDigest)
  if (outcome === 'pass' && !receipt.verified) {
    throw new TypeError('Passing flow review receipt requires an exact candidate and acceptance digest')
  }
  if (scope) receipt.scope = scope
  if (outcome === 'pass' && !scope?.held) {
    throw new TypeError('Passing flow review receipt requires a held scope footprint')
  }
  if (deployment) receipt.deployment = deployment
  return receipt
}

export function isFlowReviewReceipt(value) {
  try {
    const receipt = createFlowReviewReceipt(value)
    return receipt.kind === value?.kind
  } catch {
    return false
  }
}

// A review lane may receive the same terminal submission twice (tool retry,
// double click, or concurrent provider delivery). Serialize the whole verdict
// transaction—not just receipt emission—so an awaited revert cannot run twice.
export function createFlowReviewSingleFlight() {
  let pending = null
  return async function runFlowReviewVerdict(operation) {
    if (pending) return pending
    const current = (async () => operation())()
    pending = current
    try {
      return await current
    } finally {
      if (pending === current) pending = null
    }
  }
}
