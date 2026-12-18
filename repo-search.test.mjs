import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { repoSearch } from './repo-search.mjs'

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), 'thinkpool-find-'))
  execFileSync('git', ['init', '-q'], { cwd })
  mkdirSync(join(cwd, 'src', 'components'), { recursive: true })
  mkdirSync(join(cwd, 'src', 'assets'), { recursive: true })
  mkdirSync(join(cwd, 'docs'), { recursive: true })
  writeFileSync(join(cwd, 'src', 'assets', 'ImageLibrary.jsx'), [
    'export function ImageLibrary() {',
    '  return <section aria-label="Media collection" />',
    '}',
  ].join('\n'))
  writeFileSync(join(cwd, 'src', 'assets', 'photo-grid.css'), '.gallery { display: grid; }\n')
  writeFileSync(join(cwd, 'docs', 'architecture.md'), 'Authentication is handled by the session gateway.\n')
  execFileSync('git', ['add', '.'], { cwd })
  return cwd
}

test('natural-language search ranks matching component paths first', (t) => {
  const cwd = fixture()
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const result = repoSearch({ cwd, query: 'Find image library component in assets' })
  assert.equal(result.error, undefined)
  assert.equal(result.results[0]?.path, 'src/assets/ImageLibrary.jsx')
  assert.equal(result.results.some((item) => item.path === 'src/assets/photo-grid.css'), false)
  assert.ok(result.durationMs >= 0)
})

test('content concepts return bounded paths and line numbers without source text', (t) => {
  const cwd = fixture()
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const run = (command, args, runCwd) => {
    if (command === 'rg') {
      return `${JSON.stringify({
        type: 'match',
        data: {
          path: { text: './docs/architecture.md' },
          lines: { text: 'Authentication is handled by the session gateway.\n' },
          line_number: 1,
        },
      })}\n`
    }
    return execFileSync(command, args, { cwd: runCwd, encoding: 'utf8' })
  }
  const result = repoSearch({ cwd, query: 'login session', maxResults: 1, run })
  assert.deepEqual(result.results, [{ path: 'docs/architecture.md', line: 1 }])
  assert.equal(Object.hasOwn(result.results[0], 'text'), false)
})

test('empty and oversized queries fail closed without running a search', () => {
  const run = () => { throw new Error('must not run') }
  assert.match(repoSearch({ query: '   ', run }).error, /Use \/find/)
  assert.match(repoSearch({ query: 'x'.repeat(161), run }).error, /under 160/)
})
