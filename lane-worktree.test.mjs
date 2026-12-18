import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  createManagedLaneWorktree,
  linkLocalEnvIntoWorktree,
  removeManagedLaneWorktree,
} from './lane-worktree.mjs'

const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

test('fresh terminal gets a dedicated managed worktree from the upstream default branch', () => {
  const calls = []
  const made = []
  const links = []
  const rec = createManagedLaneWorktree({
    terminalId: 'abc12345-rest', cwd: '/repo',
    git: (args, cwd) => {
      calls.push({ args, cwd })
      if (args[1] === '--show-toplevel') return '/repo\n'
      if (args.at(-1) === 'origin/HEAD') return 'fresh-upstream-sha\n'
      return ''
    },
    fsImpl: {
      mkdirSync: (...args) => made.push(args),
      existsSync: (candidate) => candidate === '/repo/.env.local',
      symlinkSync: (...args) => links.push(args),
    },
  })
  assert.deepEqual(rec, { terminalId: 'abc12345-rest', root: '/repo', dir: '/repo/.thinkpool/worktrees/terminal-abc12345', branch: 'thinkpool/terminal/abc12345' })
  assert.deepEqual(made, [['/repo/.thinkpool/worktrees', { recursive: true }]])
  assert.deepEqual(links, [['/repo/.env.local', '/repo/.thinkpool/worktrees/terminal-abc12345/.env.local']])
  assert.deepEqual(calls.find(({ args }) => args[0] === 'worktree'), { args: ['worktree', 'add', '-b', rec.branch, rec.dir, 'origin/HEAD'], cwd: '/repo' })
})

test('checkpoint branch requires and uses its exact validated base SHA', () => {
  const calls = []
  const sha = 'a'.repeat(40)
  const rec = createManagedLaneWorktree({
    terminalId: 'branch-1234', cwd: '/repo', baseSha: sha,
    git: (args, cwd) => {
      calls.push({ args, cwd })
      if (args[1] === '--show-toplevel') return '/repo\n'
      if (args[0] === 'rev-parse' && args[2] === `${sha}^{commit}`) return `${sha}\n`
      return ''
    }, fsImpl: { mkdirSync: () => {} },
  })
  assert.equal(rec.baseSha, sha)
  assert.deepEqual(calls.find(({ args }) => args[0] === 'worktree'), { args: ['worktree', 'add', '-b', rec.branch, rec.dir, sha], cwd: '/repo' })
})

test('checkpoint branch fails closed when its SHA cannot be verified', () => {
  assert.throws(() => createManagedLaneWorktree({ terminalId: 'branch-1234', cwd: '/repo', baseSha: 'a'.repeat(40), git: (args) => args[1] === '--show-toplevel' ? '/repo' : '', fsImpl: { mkdirSync: () => {} } }), /unavailable/)
})

test('local ignored env files are linked into a worktree without copying secrets', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'thinkpool-lane-env-root-'))
  const dir = mkdtempSync(path.join(tmpdir(), 'thinkpool-lane-env-dir-'))
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }) })
  writeFileSync(path.join(root, '.env.local'), 'VITE_PUBLIC_FIXTURE=yes\n')

  assert.deepEqual(linkLocalEnvIntoWorktree({ root, dir }), ['.env.local'])
  assert.equal(existsSync(path.join(dir, '.env.local')), true)
  assert.equal(readlinkSync(path.join(dir, '.env.local')), path.join(root, '.env.local'))
  assert.deepEqual(linkLocalEnvIntoWorktree({ root, dir }), [])
})

test('fresh terminal uses origin/main when origin/HEAD is unavailable', () => {
  const calls = []
  const rec = createManagedLaneWorktree({
    terminalId: 'def67890-rest', cwd: '/repo',
    git: (args, cwd) => {
      calls.push({ args, cwd })
      if (args[1] === '--show-toplevel') return '/repo\n'
      if (args.at(-1) === 'origin/HEAD') throw new Error('unknown revision')
      if (args.at(-1) === 'origin/main') return 'fresh-main-sha\n'
      return ''
    },
    fsImpl: { mkdirSync: () => {} },
  })
  assert.deepEqual(calls.find(({ args }) => args[0] === 'worktree'), { args: ['worktree', 'add', '-b', rec.branch, rec.dir, 'origin/main'], cwd: '/repo' })
})

test('standalone repository without an upstream falls back to HEAD', () => {
  const calls = []
  const rec = createManagedLaneWorktree({
    terminalId: 'fedcba98-rest', cwd: '/repo',
    git: (args, cwd) => {
      calls.push({ args, cwd })
      if (args[1] === '--show-toplevel') return '/repo\n'
      if (args.at(-1) === 'HEAD') return 'local-head-sha\n'
      throw new Error('unknown revision')
    },
    fsImpl: { mkdirSync: () => {} },
  })
  assert.deepEqual(calls.find(({ args }) => args[0] === 'worktree'), { args: ['worktree', 'add', '-b', rec.branch, rec.dir, 'HEAD'], cwd: '/repo' })
})

test('real git: a stale checkout still creates the lane at origin/main', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'thinkpool-lane-worktree-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  git(['init', '-b', 'main'], root)
  git(['config', 'user.email', 'test@thinkpool.local'], root)
  git(['config', 'user.name', 'thinkpool Test'], root)
  writeFileSync(path.join(root, 'fixture.txt'), 'stale\n')
  git(['add', 'fixture.txt'], root)
  git(['commit', '-m', 'stale base'], root)
  const stale = git(['rev-parse', 'HEAD'], root)
  writeFileSync(path.join(root, 'fixture.txt'), 'fresh\n')
  git(['commit', '-am', 'fresh upstream'], root)
  const fresh = git(['rev-parse', 'HEAD'], root)
  git(['update-ref', 'refs/remotes/origin/main', fresh], root)
  git(['reset', '--hard', stale], root)

  const rec = createManagedLaneWorktree({ terminalId: '13572468-rest', cwd: root })
  assert.equal(git(['rev-parse', 'HEAD'], rec.dir), fresh)
  assert.equal(git(['rev-list', '--left-right', '--count', 'HEAD...origin/main'], rec.dir), '0\t0')
  removeManagedLaneWorktree({ terminalId: rec.terminalId, managedWorktree: rec })
})

test('terminal deletion removes its managed worktree and branch', () => {
  const calls = []
  const terminalId = 'abc12345-rest'
  const managedWorktree = {
    terminalId,
    root: '/repo',
    dir: '/repo/.thinkpool/worktrees/terminal-abc12345',
    branch: 'thinkpool/terminal/abc12345',
  }
  const result = removeManagedLaneWorktree({ terminalId, managedWorktree, git: (args, cwd) => calls.push({ args, cwd }) })
  assert.equal(result.removed, true)
  assert.deepEqual(calls, [
    { args: ['worktree', 'remove', managedWorktree.dir, '--force'], cwd: '/repo' },
    { args: ['branch', '-D', managedWorktree.branch], cwd: '/repo' },
  ])
})

test('arbitrary cwd or another terminal metadata is never deletion authority', () => {
  let called = false
  const git = () => { called = true }
  assert.equal(removeManagedLaneWorktree({ terminalId: 'abc12345', managedWorktree: null, git }).removed, false)
  assert.equal(removeManagedLaneWorktree({ terminalId: 'abc12345', managedWorktree: {
    terminalId: 'other', root: '/repo', dir: '/repo/.thinkpool/worktrees/terminal-abc12345', branch: 'thinkpool/terminal/abc12345',
  }, git }).removed, false)
  assert.equal(removeManagedLaneWorktree({ terminalId: 'abc12345', managedWorktree: {
    terminalId: 'abc12345', root: '/repo', dir: '/private/tmp/user-worktree', branch: 'thinkpool/terminal/abc12345',
  }, git }).removed, false)
  assert.equal(called, false)
})

import { fastForwardCheckout, fetchUpstream, gitHealth } from './lane-worktree.mjs'

test('ordinary lane fetches origin before choosing its base; a failed fetch is reported, not fatal', () => {
  const calls = []
  const reports = []
  const rec = createManagedLaneWorktree({
    terminalId: 'fetch1234', cwd: '/repo',
    git: (args, cwd) => {
      calls.push({ args, cwd })
      if (args[1] === '--show-toplevel') return '/repo\n'
      if (args[0] === 'fetch') { const e = new Error('fetch failed'); e.stderr = 'fatal: unable to access origin\nmore'; throw e }
      if (args.at(-1) === 'origin/HEAD') return 'sha\n'
      return ''
    },
    fsImpl: { mkdirSync: () => {}, existsSync: () => false, symlinkSync: () => {} },
    onUpstream: (u) => reports.push(u),
  })
  assert.equal(rec.branch, 'thinkpool/terminal/fetch123')
  assert.deepEqual(calls[1], { args: ['fetch', '--prune', '--quiet', 'origin'], cwd: '/repo' })
  assert.ok(calls.findIndex(({ args }) => args[0] === 'fetch') < calls.findIndex(({ args }) => args[0] === 'worktree'))
  assert.deepEqual(reports, [{ ok: false, reason: 'fatal: unable to access origin' }])
})

test('checkpoint lanes (exact base SHA) never fetch', () => {
  const calls = []
  const sha = 'b'.repeat(40)
  createManagedLaneWorktree({ terminalId: 'ckpt1234', cwd: '/repo', baseSha: sha, git: (args) => { calls.push(args); return args[1] === '--show-toplevel' ? '/repo' : sha }, fsImpl: { mkdirSync: () => {}, existsSync: () => false } })
  assert.equal(calls.some((args) => args[0] === 'fetch'), false)
})

test('fastForwardCheckout: fast-forwards a clean main that is behind, reports a dirty one, skips other branches', () => {
  const scenario = ({ branch = 'main', behind = '3', dirty = '' }) => {
    const calls = []
    const result = fastForwardCheckout({ cwd: '/repo', git: (args, cwd) => {
      calls.push(args)
      if (args[1] === '--show-toplevel') return '/repo'
      if (args[1] === '--abbrev-ref') return branch
      if (args[0] === 'rev-list') return behind
      if (args[0] === 'status') return dirty
      return ''
    } })
    return { calls, result }
  }
  const clean = scenario({})
  assert.deepEqual(clean.result, { behind: 3, forwarded: true })
  assert.deepEqual(clean.calls.at(-1), ['merge', '--ff-only', '--quiet', 'origin/main'])
  const dirty = scenario({ dirty: ' M src/x.js' })
  assert.deepEqual(dirty.result, { behind: 3, forwarded: false, reason: 'tracked changes present' })
  assert.equal(dirty.calls.some((a) => a[0] === 'merge'), false)
  assert.deepEqual(scenario({ behind: '0' }).result, { behind: 0, forwarded: false })
  assert.deepEqual(scenario({ branch: 'feat/x' }).result, { skipped: 'on feat/x, not main' })
})

test('gitHealth falls back to a real git when the PATH shim is broken', () => {
  const state = gitHealth({ reset: true, fsImpl: { existsSync: (p) => p === '/Library/Developer/CommandLineTools/usr/bin/git' }, probe: (bin) => {
    if (bin === 'git') { const e = new Error('spawn'); e.stderr = 'You have not agreed to the Xcode license agreements.\nrun sudo xcodebuild -license'; throw e }
  } })
  assert.equal(state.ok, true)
  assert.equal(state.binary, '/Library/Developer/CommandLineTools/usr/bin/git')
  assert.match(state.reason, /Xcode license/)
  const dead = gitHealth({ reset: true, fsImpl: { existsSync: () => false }, probe: () => { throw new Error('ENOENT') } })
  assert.deepEqual(dead, { ok: false, binary: 'git', reason: 'ENOENT' })
  gitHealth({ reset: true, probe: () => {} })   // restore a sane memo for later tests
  assert.deepEqual(fetchUpstream({ root: '/repo', git: () => '' }), { ok: true })
})
