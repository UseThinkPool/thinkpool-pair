import path from 'node:path'

const MAX_SCOPE_PATHS = 32
const MAX_PATH = 180
const MAX_OBSERVED = 32
const MAX_CHECKS = 8
const MAX_CHECK = 220
const PRIVATE_PATH = /(?:^|\/)(?:\.env(?:\.|$)|\.git(?:\/|$)|\.thinkpool(?:\/|$)|node_modules(?:\/|$))/
const SECRET = /(?:sk[_-](?:proj[_-])?[a-z0-9_-]{8,}|github_pat_[a-z0-9_]{20,}|gh[pousr]_[a-z0-9_-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{16}|npm_[a-z0-9]{24,}|bearer\s+[a-z0-9._-]{8,}|(?:api[_-]?key|access[_-]?token|auth(?:orization)?|token|secret)\s*[=:]\s*\S+)/i
const VERIFY_COMMAND = /(?:^|\s)(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|lint|check|typecheck|verify)\b|(?:^|\s)node\s+--test\b|(?:vitest|jest|playwright|eslint|tsc)\b/i

function uniqueSorted(values, max = MAX_OBSERVED) {
  return [...new Set(values)].sort().slice(0, max)
}

function repoPath(value, { allowPattern = false } = {}) {
  if (typeof value !== 'string') return null
  let text = value.trim().replaceAll('\\', '/')
  if (!text || text.length > MAX_PATH || text.startsWith('/') || /^[A-Za-z]:\//.test(text)) return null
  const directoryPattern = allowPattern && text.endsWith('/**')
  if (text.includes('*') && !directoryPattern) return null
  const bare = directoryPattern ? text.slice(0, -3) : text
  if (!bare || bare.endsWith('/') || bare.split('/').some((part) => !part || part === '.' || part === '..')) return null
  if (PRIVATE_PATH.test(bare)) return null
  const last = bare.split('/').at(-1)
  if (allowPattern && !directoryPattern && !last.includes('.') && !/^(?:Dockerfile|Makefile|LICENSE|README)$/i.test(last)) return null
  text = directoryPattern ? `${bare}/**` : bare
  return text
}

export function normalizeFlowScopePaths(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_SCOPE_PATHS) {
    throw new TypeError(`scope paths must contain 1-${MAX_SCOPE_PATHS} repo-relative entries`)
  }
  const paths = []
  for (const item of value) {
    const safe = repoPath(item, { allowPattern: true })
    if (!safe) throw new TypeError(`invalid scope path: ${JSON.stringify(item)}`)
    if (!paths.includes(safe)) paths.push(safe)
  }
  return paths.sort()
}

export function classifyFlowScope({ declared, changed } = {}) {
  const safeDeclared = normalizeFlowScopePaths(declared)
  const safeChanged = uniqueSorted((Array.isArray(changed) ? changed : []).map((item) => repoPath(item)).filter(Boolean))
  const unexpected = safeChanged.filter((file) => !safeDeclared.some((scope) =>
    scope.endsWith('/**') ? file.startsWith(scope.slice(0, -2)) : file === scope
  ))
  return { declared: safeDeclared, changed: safeChanged, unexpected, held: unexpected.length === 0 }
}

function observedPath(value, repoRoot) {
  if (typeof value !== 'string' || !value.trim()) return null
  const absoluteRoot = path.resolve(repoRoot)
  const absolute = path.isAbsolute(value) ? path.resolve(value) : path.resolve(absoluteRoot, value)
  const relative = path.relative(absoluteRoot, absolute).replaceAll('\\', '/')
  if (!relative || relative.startsWith('../') || path.isAbsolute(relative)) return null
  return repoPath(relative)
}

function safeCheck(value, repoRoot) {
  if (typeof value !== 'string') return null
  let command = value.replaceAll(path.resolve(repoRoot), '.').replace(/\s+/g, ' ').trim()
  if (!command || command.length > MAX_CHECK || SECRET.test(command) || !VERIFY_COMMAND.test(command)) return null
  return command
}

export function collectFlowScopeEvidence({ log = [], repoRoot, declared, changed } = {}) {
  const classified = classifyFlowScope({ declared, changed })
  const reads = []
  const checks = new Map()
  const successful = new Set()
  for (const event of Array.isArray(log) ? log : []) {
    if (event?.kind === 'assistant') {
      for (const block of event.blocks || []) {
        if (block?.type !== 'tool_use') continue
        const name = String(block.name || '').toLowerCase()
        if (['read', 'read_file', 'edit', 'write'].includes(name)) {
          const candidate = block.input?.file_path ?? block.input?.path
          const safe = observedPath(candidate, repoRoot)
          if (safe) reads.push(safe)
        }
        if (name === 'bash' || name === 'exec_command' || name === 'command_execution') {
          const command = safeCheck(block.input?.command ?? block.input?.cmd, repoRoot)
          if (block.id && command) checks.set(block.id, command)
        }
      }
    } else if (event?.kind === 'tool_result' && event.toolUseId && event.isError !== true) {
      successful.add(event.toolUseId)
    }
  }
  return {
    declared: classified.declared,
    read: uniqueSorted(reads),
    changed: classified.changed,
    verified: uniqueSorted([...checks].filter(([id]) => successful.has(id)).map(([, command]) => command), MAX_CHECKS),
    unexpected: classified.unexpected,
    held: classified.held,
  }
}

export function normalizeFlowScopeEvidence(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  try {
    const classified = classifyFlowScope({ declared: value.declared, changed: value.changed })
    const read = uniqueSorted((Array.isArray(value.read) ? value.read : []).map((item) => repoPath(item)).filter(Boolean))
    const verified = uniqueSorted((Array.isArray(value.verified) ? value.verified : [])
      .map((item) => typeof item === 'string' && item.length <= MAX_CHECK && !SECRET.test(item) && VERIFY_COMMAND.test(item) ? item.trim() : null)
      .filter(Boolean), MAX_CHECKS)
    if (Boolean(value.held) !== classified.held) return null
    if (JSON.stringify(uniqueSorted(Array.isArray(value.unexpected) ? value.unexpected : [])) !== JSON.stringify(classified.unexpected)) return null
    return { declared: classified.declared, read, changed: classified.changed, verified, unexpected: classified.unexpected, held: classified.held }
  } catch {
    return null
  }
}
