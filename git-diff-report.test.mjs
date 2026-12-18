import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { gitDiffReport } from './git-diff-report.mjs'

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

function repo() {
  const cwd = mkdtempSync(path.join(tmpdir(), 'thinkpool-diff-report-'))
  git(cwd, 'init', '-b', 'main')
  git(cwd, 'config', 'user.email', 'test@example.test')
  git(cwd, 'config', 'user.name', 'thinkpool Test')
  writeFileSync(path.join(cwd, 'tracked.txt'), 'one\n')
  git(cwd, 'add', 'tracked.txt')
  git(cwd, 'commit', '-m', 'Initial commit')
  git(cwd, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  return cwd
}

test('clean report says uncommitted explicitly and shows branch context', () => {
  const cwd = repo()
  const report = gitDiffReport({ cwd })
  assert.match(report, /^No uncommitted changes/m)
  assert.match(report, /Branch · main · [a-f0-9]{8}/)
  assert.match(report, /Latest commit · [a-f0-9]{8} — Initial commit/)
  assert.match(report, /Up to date with origin\/main/)
})

test('dirty report lists the current Git status instead of only a boolean', () => {
  const cwd = repo()
  writeFileSync(path.join(cwd, 'tracked.txt'), 'two\n')
  writeFileSync(path.join(cwd, 'new file.txt'), 'new\n')
  const report = gitDiffReport({ cwd })
  assert.match(report, /^2 uncommitted files/m)
  assert.match(report, /M tracked\.txt/)
  assert.match(report, /\?\? "new file\.txt"/)
})

test('report names commits not yet in the comparison branch', () => {
  const cwd = repo()
  writeFileSync(path.join(cwd, 'tracked.txt'), 'two\n')
  git(cwd, 'add', 'tracked.txt')
  git(cwd, 'commit', '-m', 'Lane change')
  const report = gitDiffReport({ cwd })
  assert.match(report, /1 commit ahead of origin\/main/)
  assert.match(report, /Commits not in origin\/main/)
  assert.match(report, /Lane change/)
})

test('clean historical head says its latest commit is already in main', () => {
  const cwd = repo()
  const previous = git(cwd, 'rev-parse', 'HEAD')
  writeFileSync(path.join(cwd, 'tracked.txt'), 'two\n')
  git(cwd, 'add', 'tracked.txt')
  git(cwd, 'commit', '-m', 'New main work')
  git(cwd, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  git(cwd, 'reset', '--hard', previous)
  const report = gitDiffReport({ cwd })
  assert.match(report, /Latest commit · [a-f0-9]{8} — Initial commit · already in origin\/main/)
  assert.match(report, /1 commit behind origin\/main/)
})
