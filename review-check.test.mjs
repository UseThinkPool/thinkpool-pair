import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { IMMUTABLE_REVIEW_READ_TOOL_EXTRAS, UNSANDBOXED_REVIEW_CHECK_TOOL_EXTRAS, readReviewFile, reviewCheckCommand, reviewCheckEnv, killTree, runProcess, runReviewCheck, validateReviewTarget } from './review-check.mjs'

test('immutable reads are approval-free but target-defined checks advertise host risk', () => {
  assert.deepEqual(IMMUTABLE_REVIEW_READ_TOOL_EXTRAS, {
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  })
  assert.deepEqual(UNSANDBOXED_REVIEW_CHECK_TOOL_EXTRAS, {
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  })
})

test('review checks reject command injection and unapproved scripts', () => {
  assert.throws(() => reviewCheckCommand('npm-run:test;rm-rf'), /unapproved/)
  assert.throws(() => reviewCheckCommand('npm-run:private'), /unapproved review check/)
  assert.deepEqual(reviewCheckCommand('npm-build'), { command: 'npm', args: ['run', 'build'] })
})

test('review check archives the pinned SHA, ignores later tree changes, and cleans scratch', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-review-fixture-'))
  const scratchParent = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-review-scratch-'))
  try {
    execFileSync('git', ['init'], { cwd: repo }); execFileSync('git', ['config', 'user.email', 'test@example.test'], { cwd: repo }); execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo })
    fs.writeFileSync(path.join(repo, 'x.test.mjs'), "import test from 'node:test'; test('pinned',()=>{});\n")
    execFileSync('git', ['add', '.'], { cwd: repo }); execFileSync('git', ['commit', '-m', 'pinned'], { cwd: repo })
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
    fs.writeFileSync(path.join(repo, 'x.test.mjs'), 'throw new Error("dirty must not run")\n')
    const result = await runReviewCheck({ target: 'builder', checkId: 'node-test', snapshots: [{ taskKey: 'builder', cwd: repo, sha }], env: { PATH: process.env.PATH, TP_ACCESS_TOKEN: 'secret', HOME: '/unsafe' }, tmpdir: scratchParent })
    assert.equal(result.pass, true)
    assert.equal(result.sha, sha)
    assert.equal(result.command[0], 'node')
    assert.deepEqual(fs.readdirSync(scratchParent), [], 'archive scratch is removed after execution')
  } finally { fs.rmSync(repo, { recursive: true, force: true }); fs.rmSync(scratchParent, { recursive: true, force: true }) }
})

test('review process escalates after ignored SIGTERM and settles promptly', async () => {
  const started = Date.now()
  const result = await runProcess(process.execPath, ['-e', 'process.on("SIGTERM",()=>{}); setInterval(()=>{}, 1000)'], { env: { PATH: process.env.PATH }, timeoutMs: 50, killGraceMs: 50 })
  assert.equal(result.timedOut, true)
  assert.ok(Date.now() - started < 1500)
})

test('Windows taskkill cleanup is deadline-bounded when taskkill hangs', async () => {
  const hungTaskkill = { once() {}, kill() { this.killed = true } }
  const started = Date.now()
  const result = await killTree({ pid: 1234, kill() { return true } }, 'SIGKILL', {
    platform: 'win32', taskkillTimeoutMs: 20, spawnImpl: () => hungTaskkill,
  })
  assert.equal(result, false)
  assert.equal(hungTaskkill.killed, true)
  assert.ok(Date.now() - started < 500)
})

test('review checks require an immutable pinned target and strip bridge secrets', async () => {
  assert.throws(() => validateReviewTarget('../builder', []), /invalid reviewed target/)
  assert.throws(() => validateReviewTarget('builder', []), /not pinned/)
  assert.deepEqual(validateReviewTarget('builder', [{ taskKey: 'builder', cwd: process.cwd(), sha: 'a'.repeat(40) }]).sha, 'a'.repeat(40))
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-review-env-test-'))
  try {
    const env = await reviewCheckEnv({ PATH: '/bin', TP_ACCESS_TOKEN: 'no', HERMES_HOME: 'no', API_KEY: 'no', SAFE: 'yes', HOME: '/unsafe' }, root)
    assert.equal(env.PATH, '/bin')
    assert.notEqual(env.HOME, '/unsafe')
    assert.ok(fs.statSync(env.HOME).isDirectory())
    assert.ok(fs.statSync(env.TMPDIR).isDirectory())
    assert.equal('TP_ACCESS_TOKEN' in env, false)
    assert.equal('SAFE' in env, false)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('manual review reads only a regular file from its pinned git snapshot', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-review-read-'))
  try {
    execFileSync('git', ['init'], { cwd: repo }); execFileSync('git', ['config', 'user.email', 'test@example.test'], { cwd: repo }); execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo })
    fs.writeFileSync(path.join(repo, 'proof.txt'), 'pinned source\n')
    fs.symlinkSync('proof.txt', path.join(repo, 'link.txt'))
    execFileSync('git', ['add', '.'], { cwd: repo }); execFileSync('git', ['commit', '-m', 'snapshot'], { cwd: repo })
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
    fs.writeFileSync(path.join(repo, 'proof.txt'), 'live tree must not leak\n')
    const snapshots = [{ taskKey: 'parent', cwd: repo, sha }]
    assert.deepEqual(await readReviewFile({ target: 'parent', filePath: 'proof.txt', snapshots }), { target: 'parent', sha, path: 'proof.txt', content: 'pinned source\n', bytes: 14 })
    await assert.rejects(readReviewFile({ target: 'parent', filePath: '../proof.txt', snapshots }), /invalid review path/)
    await assert.rejects(readReviewFile({ target: 'parent', filePath: 'link.txt', snapshots }), /regular file/)
  } finally { fs.rmSync(repo, { recursive: true, force: true }) }
})
