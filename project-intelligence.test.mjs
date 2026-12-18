import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { currentProjectIdentity, formatProjectIntelligence, ProjectIntelligence, PROJECT_INTELLIGENCE_TOOL_ANNOTATIONS } from './project-intelligence.mjs'

const execFileAsync = promisify(execFile)

const identity = { root: '/repo/worktree', head: 'a'.repeat(40), dirty: false, fingerprint: 'clean-a' }

test('dirty fingerprint changes when an already-modified file changes again', async () => {
  const repo = await mkdtemp(path.join(os.tmpdir(), 'thinkpool-project-identity-'))
  const run = (args) => execFileAsync('git', args, { cwd: repo })
  try {
    await run(['init', '-q'])
    await run(['config', 'user.name', 'thinkpool test'])
    await run(['config', 'user.email', 'test@thinkpool.invalid'])
    await writeFile(path.join(repo, 'same-size.js'), 'one\n')
    await run(['add', 'same-size.js'])
    await run(['commit', '-qm', 'initial'])
    await writeFile(path.join(repo, 'same-size.js'), 'two\n')
    const first = await currentProjectIdentity(repo)
    await writeFile(path.join(repo, 'same-size.js'), 'six\n')
    const second = await currentProjectIdentity(repo)
    assert.equal(first.dirty, true)
    assert.equal(second.dirty, true)
    assert.notEqual(first.fingerprint, second.fingerprint)
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

test('indexes the exact worktree and returns bounded structural symbol results', async () => {
  const calls = []
  let listed = 0
  const backend = {
    async callTool(name, args) {
      calls.push([name, args])
      if (name === 'list_projects') {
        listed++
        return {
          projects: listed === 1 ? [] : [{ name: 'worktree', root_path: identity.root, git: { head_sha: identity.head } }],
        }
      }
      if (name === 'index_repository') return { ok: true }
      if (name === 'search_graph') {
        return {
          total: 20,
          has_more: true,
          results: Array.from({ length: 20 }, (_, i) => ({
            name: `symbol${i}`,
            qualified_name: `worktree.pkg.symbol${i}`,
            label: 'Function',
            file_path: `src/f${i}.js`,
            start_line: i + 1,
            end_line: i + 2,
            source: 'must not leak',
          })),
        }
      }
      throw new Error(`unexpected ${name}`)
    },
  }
  const intelligence = new ProjectIntelligence({
    cwd: identity.root,
    identity: async () => identity,
    backend,
  })
  const result = await intelligence.query({ operation: 'search_code', query: 'symbol', limit: 4 })
  assert.equal(result.status, 'ok')
  assert.equal(result.items.length, 4)
  assert.equal(result.hasMore, true)
  assert.equal(result.nextCursor, '4')
  assert.equal(Object.hasOwn(result.items[0], 'source'), false)
  assert.equal(result.items[0].qualified_name, 'pkg.symbol0')
  assert.deepEqual(calls.slice(0, 2).map(([name]) => name), ['list_projects', 'index_repository'])
  assert.equal(calls[1][1].repo_path, identity.root)
  assert.equal(calls[1][1].mode, 'fast')
})

test('reuses a fresh exact-worktree graph and supports bounded traces', async () => {
  const calls = []
  const backend = {
    async callTool(name, args) {
      calls.push([name, args])
      if (name === 'list_projects') {
        return { projects: [{ name: 'worktree', root_path: identity.root, git: { head_sha: identity.head } }] }
      }
      if (name === 'trace_path') {
        return {
          callers: [
            { name: 'a', qualified_name: 'worktree.a', hop: 1, source: 'must not leak' },
          ],
          callees: [
            { name: 'b', qualified_name: 'worktree.b', hop: 1, source: 'must not leak' },
          ],
        }
      }
      throw new Error(`unexpected ${name}`)
    },
  }
  const intelligence = new ProjectIntelligence({ cwd: identity.root, identity: async () => identity, backend })
  const result = await intelligence.query({ operation: 'trace_code', symbol: 'run', direction: 'inbound', depth: 2, limit: 1 })
  assert.equal(result.status, 'ok')
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0].qualified_name, 'a')
  assert.equal(result.items[0].relationship, 'caller')
  assert.equal(result.items[0].depth, 1)
  assert.equal(Object.hasOwn(result.items[0], 'source'), false)
  assert.equal(result.nextCursor, '1')
  assert.deepEqual(calls.map(([name]) => name), ['list_projects', 'trace_path'])
  assert.equal(calls[1][1].project, 'worktree')
  assert.equal(calls[1][1].function_name, 'worktree.run')
  assert.equal(calls[1][1].depth, 2)
})

test('reports a matching-head dirty worktree stale until its fingerprint is refreshed', async () => {
  const dirtyIdentity = { ...identity, dirty: true, fingerprint: 'dirty-a' }
  const backend = {
    async callTool(name) {
      if (name === 'list_projects') {
        return { projects: [{ name: 'worktree', root_path: identity.root, git: { head_sha: identity.head } }] }
      }
      throw new Error(`unexpected ${name}`)
    },
  }
  const intelligence = new ProjectIntelligence({ cwd: identity.root, identity: async () => dirtyIdentity, backend })
  const result = await intelligence.query({ operation: 'status' })
  assert.equal(result.status, 'stale')
  assert.match(result.message, /worktree changed/)
})

test('paginates large symbol reads without exposing absolute worktree paths', async () => {
  const backend = {
    async callTool(name) {
      if (name === 'list_projects') {
        return { projects: [{ name: 'worktree', root_path: identity.root, git: { head_sha: identity.head } }] }
      }
      if (name === 'get_code_snippet') return { source: `${identity.root}/start ${'x'.repeat(13_000)} /Users/max/private/file.js end` }
      throw new Error(`unexpected ${name}`)
    },
  }
  const intelligence = new ProjectIntelligence({ cwd: identity.root, identity: async () => identity, backend })
  const first = await intelligence.query({ operation: 'read_symbol', symbol: 'run' })
  assert.equal(first.text.length, 12_000)
  assert.equal(first.text.includes(identity.root), false)
  assert.equal(first.text.includes('/Users/max/private'), false)
  assert.match(first.text, /^<worktree>\/start x/)
  assert.equal(first.hasMore, true)
  assert.equal(first.nextCursor, '12000')
  const second = await intelligence.query({ operation: 'read_symbol', symbol: 'run', cursor: first.nextCursor })
  assert.equal(second.hasMore, false)
  assert.equal(second.text.includes('/Users/max/private'), false)
  assert.match(second.text, /<host-path> end$/)
})

test('returns an honest error when the native backend rejects a symbol read', async () => {
  const backend = {
    async callTool(name) {
      if (name === 'list_projects') {
        return { projects: [{ name: 'worktree', root_path: identity.root, git: { head_sha: identity.head } }] }
      }
      if (name === 'get_code_snippet') throw new Error('symbol not found')
      throw new Error(`unexpected ${name}`)
    },
  }
  const intelligence = new ProjectIntelligence({ cwd: identity.root, identity: async () => identity, backend })
  const result = await intelligence.query({ operation: 'read_symbol', symbol: 'missing' })
  assert.equal(result.status, 'error')
  assert.equal(result.message, 'symbol not found')
  assert.equal(result.text, undefined)
})

test('formats structural searches and traces without placeholder noise', () => {
  const search = formatProjectIntelligence({
    operation: 'search_code', status: 'ok',
    items: [{ label: 'Function', qualified_name: 'pkg.run', file_path: 'src/run.js', start_line: 4 }],
  })
  const trace = formatProjectIntelligence({
    operation: 'trace_code', status: 'ok',
    items: [{ relationship: 'caller', qualified_name: 'pkg.main', depth: 2 }],
  })
  assert.match(search, /Function pkg\.run — src\/run\.js:4/)
  assert.match(trace, /caller pkg\.main \(hop 2\)/)
  assert.doesNotMatch(trace, /\?:\?/)
})

test('tool metadata is honestly read-only and closed-world', () => {
  assert.deepEqual(PROJECT_INTELLIGENCE_TOOL_ANNOTATIONS, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  })
})
