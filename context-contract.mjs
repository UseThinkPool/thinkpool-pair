// Deterministic, local-only description of the safe context thinkpool supplies
// to a native runtime. This is deliberately not a transcript store.

import { createHash } from 'node:crypto'

export const CONTEXT_CONTRACT_VERSION = 1
export const CONTEXT_OMISSIONS = Object.freeze(['raw_pty', 'credentials', 'absolute_paths', 'unapproved_cross_room'])
export const CONTEXT_SOURCE_POLICY = Object.freeze([
  Object.freeze({ kind: 'current_user_turn', maxBytes: 8192 }),
  Object.freeze({ kind: 'room_now_delta', maxBytes: 4096 }),
  Object.freeze({ kind: 'flow_slice_digest', maxBytes: 8192 }),
  Object.freeze({ kind: 'approved_human_response', maxBytes: 4096 }),
])

const BY_KIND = new Map(CONTEXT_SOURCE_POLICY.map((source) => [source.kind, source]))
const HOST_PATH = /(?:\/home\/|\/users\/|\/private\/|\/tmp\/|[a-z]:\\|\\\\|(?:^|[\\/])\.\.(?:[\\/]|$))/i
const SECRET_KEY = /(secret|token|password|authorization|api.?key|private.?key)/i
const SECRET_VALUE = /(?:sk-[a-z0-9_-]{8,}|gsk_[a-z0-9_-]{8,}|AIza[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|xox[baprs]-[a-z0-9-]{10,}|AKIA[0-9A-Z]{16}|sbp_[a-z0-9]{20,}|eyJ[a-z0-9_-]{16,}\.[a-z0-9_-]{16,}\.[a-z0-9_-]{8,}|bearer\s+[a-z0-9._-]{8,})/i
const PROHIBITED = /(?:raw transcript|tool args?|chain[ -]of[ -]thought|hidden reasoning|system prompt|environment dump|provider key|BEGIN (?:RSA |OPENSSH )?PRIVATE KEY)/i
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,159}$/
const bytes = (value) => {
  try {
    const serialized = typeof value === 'string' ? value : JSON.stringify(value)
    return new TextEncoder().encode(serialized ?? '').length
  } catch {
    return Infinity
  }
}
const stable = (value) => Array.isArray(value)
  ? value.map(stable)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]))
    : value

export function isSafeContextValue(value, maxBytes = 8192) {
  if (value == null || bytes(value) > maxBytes) return false
  const visit = (node) => {
    if (typeof node === 'string') return node.length <= 2048 && !HOST_PATH.test(node) && !SECRET_VALUE.test(node) && !PROHIBITED.test(node)
    if (node == null || typeof node === 'number' || typeof node === 'boolean') return true
    if (Array.isArray(node)) return node.length <= 64 && node.every(visit)
    if (typeof node !== 'object') return false
    return Object.entries(node).every(([key, child]) => !SECRET_KEY.test(key) && visit(child))
  }
  return visit(value)
}

function safeRef(ref) {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return null
  if (!SAFE_REF.test(String(ref.type || '')) || !SAFE_REF.test(String(ref.id || ''))) return null
  return { type: String(ref.type), id: String(ref.id) }
}

// The visible room receives only lane identity/status aggregates, never terminal
// snippets or host worktree paths. This intentionally trades detail for privacy.
export function projectRoomContext(roomNow) {
  const lines = String(roomNow || '').split('\n')
  const lanes = []
  let worktrees = 0
  for (const line of lines) {
    const lane = line.match(/^\s*-\s*([A-Za-z0-9._:@-]{4,160})\s+·\s+"([^"\n]{1,160})"\s+·\s+[^·\n]+\s+·\s+([^·\n]+)/)
    if (lane && isSafeContextValue(lane[2], 512) && isSafeContextValue(lane[3], 128)) {
      lanes.push({ ref: lane[1], title: lane[2].trim(), state: lane[3].trim() })
      continue
    }
    if (/^\s*-\s*\S+\s+[0-9a-f]{7,40}\s+\[/.test(line)) worktrees++
  }
  const projection = { lanes: lanes.slice(0, 32), worktreeCount: Math.min(worktrees, 999) }
  return isSafeContextValue(projection, 4096) ? projection : { lanes: [], worktreeCount: 0 }
}

export function formatRoomContextProjection(roomNow) {
  const projection = projectRoomContext(roomNow)
  if (!projection.lanes.length && !projection.worktreeCount) return ''
  const laneText = projection.lanes.map((lane) => `${lane.ref} · ${lane.title} · ${lane.state}`).join('\n')
  return ['ROOM NOW (safe projection):', laneText, projection.worktreeCount ? `Active git worktrees: ${projection.worktreeCount}` : ''].filter(Boolean).join('\n')
}

export function buildContextManifest({ promptBundle = {}, sources = [] } = {}) {
  const accepted = new Map()
  for (const candidate of Array.isArray(sources) ? sources : []) {
    const policy = BY_KIND.get(candidate?.kind)
    if (!policy || accepted.has(policy.kind)) continue
    const ref = candidate.ref == null ? null : safeRef(candidate.ref)
    if (candidate.ref != null && !ref) continue
    if (candidate.value != null && !isSafeContextValue(candidate.value, policy.maxBytes)) continue
    accepted.set(policy.kind, ref ? { kind: policy.kind, ref, maxBytes: policy.maxBytes } : { kind: policy.kind, maxBytes: policy.maxBytes })
  }
  const manifest = {
    version: CONTEXT_CONTRACT_VERSION,
    promptBundle: { version: Number(promptBundle?.version) || 1, hash: /^[a-f0-9]{64}$/i.test(String(promptBundle?.hash || '')) ? String(promptBundle.hash).toLowerCase() : null },
    sources: CONTEXT_SOURCE_POLICY.map((policy) => accepted.get(policy.kind)).filter(Boolean),
    omissions: [...CONTEXT_OMISSIONS],
  }
  return Object.freeze({ ...manifest, hash: createHash('sha256').update(JSON.stringify(stable(manifest))).digest('hex') })
}
