// Runtime-neutral structural project intelligence for the bridge-owned
// thinkpool MCP. The codebase graph is local and persistent; every operation is
// pinned to the lane's exact Git worktree and refreshes when that worktree moves.

import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const require = createRequire(import.meta.url)

const MAX_ITEMS = 12
const MAX_TEXT = 12_000
const MAX_CURSOR = 99_999_999
const OPERATIONS = new Set(['status', 'search_code', 'trace_code', 'read_symbol'])
const COMMON_HOST_PATH = /(?:file:\/\/)?(?:[a-z]:\\|\\\\|\/(?:users|home|private|tmp|var\/folders|volumes|root|workspace|workspaces|mnt|srv|opt|etc)\/)[^\s"'`<>]*/gi

export const PROJECT_INTELLIGENCE_OPERATIONS = Object.freeze([...OPERATIONS])

export const PROJECT_INTELLIGENCE_TOOL_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
})

const boundedInt = (value, fallback, min, max) => {
  const number = Number(value)
  return Number.isFinite(number) ? Math.max(min, Math.min(max, Math.trunc(number))) : fallback
}

const safeText = (value, max = MAX_TEXT) => String(value ?? '').slice(0, max)
const redactHostPaths = (value, root = '') => {
  const text = String(value ?? '')
  return (root ? text.replaceAll(root, '<worktree>') : text)
    .replace(COMMON_HOST_PATH, '<host-path>')
}

const SAFE_ITEM_KEYS = new Set([
  'name', 'qualified_name', 'label', 'file_path', 'start_line', 'end_line',
  'rank', 'from', 'to', 'relationship', 'depth', 'risk', 'signature',
])

const safeItem = (item, { projectName = '', root = '' } = {}) => {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return {}
  const sanitize = (value) => safeText(redactHostPaths(value, root), 2_000)
    .replace(new RegExp(`^${projectName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.`), '')
  const safeValue = (value, depth = 0) => {
    if (typeof value === 'string') return sanitize(value)
    if (typeof value === 'number') return Number.isFinite(value) ? value : null
    if (typeof value === 'boolean' || value == null) return value
    if (depth >= 2) return null
    if (Array.isArray(value)) return value.slice(0, 20).map((entry) => safeValue(entry, depth + 1))
    if (typeof value === 'object') {
      return Object.fromEntries(Object.entries(value)
        .filter(([key]) => SAFE_ITEM_KEYS.has(key))
        .map(([key, entry]) => [key, safeValue(entry, depth + 1)]))
    }
    return null
  }
  return Object.fromEntries([...SAFE_ITEM_KEYS].flatMap((key) => Object.hasOwn(item, key)
    ? [[key, safeValue(item[key])]]
    : []))
}

const parseToolResult = (value) => {
  if (value?.structuredContent && typeof value.structuredContent === 'object') return value.structuredContent
  if (value && typeof value === 'object' && !Array.isArray(value) && !value.content) return value
  const text = Array.isArray(value?.content)
    ? value.content.filter((item) => item?.type === 'text').map((item) => item.text || '').join('\n')
    : ''
  try { return JSON.parse(text) } catch { return { text } }
}

export async function currentProjectIdentity(cwd = process.cwd()) {
  const options = { cwd, encoding: 'utf8', timeout: 5_000, maxBuffer: 4 * 1024 * 1024 }
  const [{ stdout: root }, { stdout: head }, { stdout: status }] = await Promise.all([
    execFileAsync('git', ['rev-parse', '--show-toplevel'], options),
    execFileAsync('git', ['rev-parse', 'HEAD'], options),
    execFileAsync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], options),
  ])
  const normalizedRoot = root.trim()
  const normalizedHead = head.trim()
  const dirtyState = status
  const entries = dirtyState.split('\0')
  const dirtyPaths = []
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]
    if (!entry) continue
    dirtyPaths.push(entry.slice(3))
    if (/[RC]/.test(entry.slice(0, 2))) index++
  }
  const fingerprint = createHash('sha256').update(`${normalizedHead}\n${dirtyState}`)
  for (const relativePath of dirtyPaths) {
    try {
      const stat = await lstat(path.join(normalizedRoot, relativePath), { bigint: true })
      fingerprint.update(`\n${relativePath}\0${stat.mode}\0${stat.size}\0${stat.mtimeNs}\0${stat.ctimeNs}`)
    } catch {
      fingerprint.update(`\n${relativePath}\0missing`)
    }
  }
  return {
    root: normalizedRoot,
    head: normalizedHead,
    dirty: !!dirtyState,
    fingerprint: fingerprint.digest('hex'),
  }
}

class LocalCodebaseBackend {
  constructor({ cwd }) {
    this.cwd = cwd
    this.client = null
    this.connecting = null
  }

  async connect() {
    if (this.client) return this.client
    if (!this.connecting) {
      this.connecting = (async () => {
        const [{ Client }, { StdioClientTransport }] = await Promise.all([
          import('@modelcontextprotocol/sdk/client/index.js'),
          import('@modelcontextprotocol/sdk/client/stdio.js'),
        ])
        let bin
        try {
          bin = require.resolve('codebase-memory-mcp/bin.js')
        } catch {
          throw new Error('The optional structural engine is unavailable in this bridge installation.')
        }
        const transport = new StdioClientTransport({
          command: process.execPath,
          args: [bin],
          cwd: this.cwd,
          stderr: 'ignore',
        })
        const client = new Client({ name: 'thinkpool-project-intelligence', version: '1.0.0' })
        await client.connect(transport)
        this.client = client
        return client
      })().finally(() => { this.connecting = null })
    }
    return await this.connecting
  }

  async callTool(name, args) {
    const client = await this.connect()
    const result = await client.callTool({ name, arguments: args || {} })
    const parsed = parseToolResult(result)
    if (result?.isError) throw new Error(parsed?.text || `${name} failed`)
    return parsed
  }

  async close() {
    const client = this.client
    this.client = null
    if (client) await client.close().catch(() => {})
  }
}

const sameRoot = (left, right) => String(left || '').replace(/\/+$/, '') === String(right || '').replace(/\/+$/, '')

export class ProjectIntelligence {
  constructor({
    cwd = process.cwd(),
    identity = currentProjectIdentity,
    backend = null,
  } = {}) {
    this.cwd = cwd
    this.identity = identity
    this.backend = backend || new LocalCodebaseBackend({ cwd })
    this.indexedFingerprints = new Map()
  }

  async projects() {
    const value = await this.backend.callTool('list_projects', {})
    return Array.isArray(value?.projects) ? value.projects : []
  }

  async exactProject(identity, { refresh = true } = {}) {
    let projects = await this.projects()
    let project = projects.find((item) => sameRoot(item?.root_path, identity.root)) || null
    const indexedHead = project?.git?.head_sha || null
    const fingerprintFresh = this.indexedFingerprints.get(identity.root) === identity.fingerprint
    const needsRefresh = !project || indexedHead !== identity.head || (identity.dirty && !fingerprintFresh)
    if (refresh && needsRefresh) {
      await this.backend.callTool('index_repository', { repo_path: identity.root, mode: 'fast' })
      this.indexedFingerprints.set(identity.root, identity.fingerprint)
      projects = await this.projects()
      project = projects.find((item) => sameRoot(item?.root_path, identity.root)) || null
    }
    return { project, indexedHead: project?.git?.head_sha || indexedHead, needsRefresh }
  }

  async query(args = {}) {
    const operation = OPERATIONS.has(args.operation) ? args.operation : 'status'
    let identity
    try {
      identity = await this.identity(this.cwd)
    } catch (error) {
      return { version: 1, operation, status: 'error', message: `Project identity unavailable: ${safeText(redactHostPaths(error?.message || error), 300)}` }
    }
    const projectInfo = (indexedHead = null) => ({
      head: identity.head,
      indexedHead,
      dirty: identity.dirty,
    })

    try {
      if (operation === 'status') {
        const { project, indexedHead, needsRefresh } = await this.exactProject(identity, { refresh: false })
        const status = !project ? 'missing' : needsRefresh ? 'stale' : 'ready'
        return {
          version: 1,
          operation,
          status,
          project: projectInfo(indexedHead),
          message: status === 'ready'
            ? 'The exact worktree has a structural index.'
            : status === 'missing'
              ? 'The exact worktree will be indexed on the first code query.'
              : 'The worktree changed; the next code query will refresh its structural index.',
        }
      }

      const { project, indexedHead } = await this.exactProject(identity)
      if (!project?.name) {
        return { version: 1, operation, status: 'error', project: projectInfo(indexedHead), message: 'The structural index did not register this worktree.' }
      }

      if (operation === 'search_code') {
        const query = safeText(args.query, 240).trim()
        if (!query) return { version: 1, operation, status: 'error', project: projectInfo(indexedHead), message: 'search_code needs a query.' }
        const limit = boundedInt(args.limit, 8, 1, MAX_ITEMS)
        const offset = boundedInt(args.cursor, 0, 0, MAX_CURSOR)
        const raw = await this.backend.callTool('search_graph', {
          project: project.name,
          query,
          limit,
          offset,
          include_connected: false,
        })
        const items = (Array.isArray(raw?.results) ? raw.results : []).slice(0, limit)
          .map((item) => safeItem(item, { projectName: project.name, root: identity.root }))
        const total = Math.max(items.length, Number(raw?.total) || 0)
        const hasMore = raw?.has_more === true || offset + items.length < total
        return {
          version: 1,
          operation,
          status: 'ok',
          project: projectInfo(project?.git?.head_sha || indexedHead),
          items,
          total,
          hasMore,
          nextCursor: hasMore ? String(offset + items.length) : null,
        }
      }

      if (operation === 'trace_code') {
        const symbol = safeText(args.symbol, 300).trim()
        if (!symbol) return { version: 1, operation, status: 'error', project: projectInfo(indexedHead), message: 'trace_code needs a symbol.' }
        const backendSymbol = symbol.startsWith(`${project.name}.`) ? symbol : `${project.name}.${symbol}`
        const raw = await this.backend.callTool('trace_path', {
          project: project.name,
          function_name: backendSymbol,
          direction: ['inbound', 'outbound', 'both'].includes(args.direction) ? args.direction : 'both',
          depth: boundedInt(args.depth, 3, 1, 5),
          mode: 'calls',
          include_tests: args.includeTests === true,
        })
        const sourceItems = [
          ...(Array.isArray(raw?.callers) ? raw.callers.map((item) => ({
            ...item, relationship: 'caller', depth: item?.hop,
          })) : []),
          ...(Array.isArray(raw?.callees) ? raw.callees.map((item) => ({
            ...item, relationship: 'callee', depth: item?.hop,
          })) : []),
          ...(Array.isArray(raw?.paths) ? raw.paths : []),
          ...(Array.isArray(raw?.results) ? raw.results : []),
        ]
        const limit = boundedInt(args.limit, 8, 1, MAX_ITEMS)
        const offset = boundedInt(args.cursor, 0, 0, MAX_CURSOR)
        const items = sourceItems.slice(offset, offset + limit)
          .map((item) => safeItem(item, { projectName: project.name, root: identity.root }))
        const total = Math.max(sourceItems.length, Number(raw?.total) || 0)
        const hasMore = offset + items.length < total
        return {
          version: 1,
          operation,
          status: 'ok',
          project: projectInfo(project?.git?.head_sha || indexedHead),
          items,
          total,
          hasMore,
          nextCursor: hasMore ? String(offset + items.length) : null,
        }
      }

      const symbol = safeText(args.symbol, 300).trim()
      if (!symbol) return { version: 1, operation, status: 'error', project: projectInfo(indexedHead), message: 'read_symbol needs a symbol.' }
      const backendSymbol = symbol.startsWith(`${project.name}.`) ? symbol : `${project.name}.${symbol}`
      const raw = await this.backend.callTool('get_code_snippet', {
        project: project.name,
        qualified_name: backendSymbol,
        include_neighbors: false,
      })
      const sourceText = redactHostPaths(raw?.source || raw?.snippet || raw?.code || raw?.text || JSON.stringify(raw), identity.root)
      const offset = boundedInt(args.cursor, 0, 0, MAX_CURSOR)
      const text = sourceText.slice(offset, offset + MAX_TEXT)
      const hasMore = offset + text.length < sourceText.length
      return {
        version: 1,
        operation,
        status: 'ok',
        project: projectInfo(project?.git?.head_sha || indexedHead),
        text,
        hasMore,
        nextCursor: hasMore ? String(offset + text.length) : null,
      }
    } catch (error) {
      const message = safeText(redactHostPaths(error?.message || error, identity.root), 500)
      return { version: 1, operation, status: 'error', project: projectInfo(), message }
    }
  }

  async close() {
    await this.backend.close?.()
  }
}

export function formatProjectIntelligence(result) {
  const header = `project_intelligence ${result.operation}: ${result.status}`
  if (result.message) return `${header}\n${result.message}`
  if (result.text != null) return `${header}\n${result.text}`
  const rows = (result.items || []).map((item) => {
    if (item.qualified_name && item.relationship) {
      return `${item.relationship} ${item.qualified_name}${item.depth ? ` (hop ${item.depth})` : ''}`
    }
    if (item.qualified_name) {
      return `${item.label || 'Symbol'} ${item.qualified_name}${item.file_path ? ` — ${item.file_path}:${item.start_line || '?'}` : ''}`
    }
    return JSON.stringify(item)
  })
  const page = result.nextCursor ? `\nnextCursor=${result.nextCursor}` : ''
  return `${header}\n${rows.join('\n') || 'No results.'}${page}`
}
