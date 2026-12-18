import assert from 'node:assert/strict'
import test from 'node:test'
import path from 'node:path'
import { discoverRepoRoots, resolveRepoChoice, repoNames } from './repo-roots.mjs'

const fakeFs = (tree) => ({
  existsSync: (p) => tree.has(p),
  readdirSync: (dir) => {
    const kids = [...tree].filter((p) => path.dirname(p) === dir && path.basename(p) !== '.git')
    if (!kids.length && !tree.has(dir)) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e }
    return kids.map((p) => ({ name: path.basename(p), isDirectory: () => true }))
  },
})

test('discovers git repos under ~/Projects, bridge cwd first, non-repos skipped', () => {
  const tree = new Set([
    '/h/Projects', '/h/Projects/thinkpool', '/h/Projects/thinkpool/.git',
    '/h/Projects/keylight', '/h/Projects/keylight/.git',
    '/h/Projects/notes',   // no .git
  ])
  const repos = discoverRepoRoots({ cwd: '/h/Projects/thinkpool', homeDir: '/h', fsImpl: fakeFs(tree), env: {} })
  assert.deepEqual(repoNames(repos), ['thinkpool', 'keylight'])
  assert.equal(repos[1].dir, '/h/Projects/keylight')
})

test('TP_REPO_ROOTS adds scan parents', () => {
  const tree = new Set(['/h/Projects/thinkpool', '/h/Projects/thinkpool/.git', '/opt/work', '/opt/work/api', '/opt/work/api/.git'])
  const repos = discoverRepoRoots({ cwd: '/h/Projects/thinkpool', homeDir: '/h', fsImpl: fakeFs(tree), env: { TP_REPO_ROOTS: '/opt/work' } })
  assert.deepEqual(repoNames(repos), ['thinkpool', 'api'])
})

test('resolves by name (case-insensitive), unique partial, or exact path; refuses the rest', () => {
  const repos = [{ name: 'thinkpool', dir: '/h/Projects/thinkpool' }, { name: 'keylight', dir: '/h/Projects/keylight' }]
  assert.equal(resolveRepoChoice('KeyLight', repos).repo.dir, '/h/Projects/keylight')
  assert.equal(resolveRepoChoice('key', repos).repo.name, 'keylight')
  assert.equal(resolveRepoChoice('/h/Projects/thinkpool', repos).repo.name, 'thinkpool')
  assert.match(resolveRepoChoice('/etc', repos).error, /no repository named/)
  assert.match(resolveRepoChoice('', repos).error, /name a repository/)
  assert.match(resolveRepoChoice('t', repos).error, /Known: thinkpool, keylight/)
})
