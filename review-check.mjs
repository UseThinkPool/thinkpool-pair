// Fixed, bridge-owned review checks. Models receive only { target, checkId }.
// This is host execution parity with Claude/Codex Flow, not a malicious-code sandbox.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const CHECKS = Object.freeze({
  'node-test': ['node', ['--test']], 'npm-test': ['npm', ['test']],
  'npm-build': ['npm', ['run', 'build']], pytest: ['pytest', []],
  'cargo-test': ['cargo', ['test']], 'go-test': ['go', ['test', './...']],
})
const OUTPUT_CAP = 512 * 1024

// Codex's native read-only/review mode never raises approval cards. Mark only
// the pinned Git-blob reader as approval-free: it cannot execute target code,
// mutate the target, or reach the open world.
export const IMMUTABLE_REVIEW_READ_TOOL_EXTRAS = Object.freeze({
  annotations: Object.freeze({
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  }),
})

// Fixed check ids prevent command injection, but the selected check still runs
// target-defined code. The scratch archive protects the reviewed worktree; it
// is not an OS filesystem/network sandbox. Advertise that boundary honestly so
// approvalPolicy=never reviewers refuse execution instead of silently granting
// host/open-world authority. Sandboxed runners can still expose this behind an
// explicit approval in runtimes that support one.
export const UNSANDBOXED_REVIEW_CHECK_TOOL_EXTRAS = Object.freeze({
  annotations: Object.freeze({
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  }),
})

export function reviewCheckCommand(checkId) {
  if (!Object.hasOwn(CHECKS, checkId)) throw new Error('unapproved review check')
  const [command, args] = CHECKS[checkId]
  return { command, args: [...args] }
}

export async function reviewCheckEnv(env = process.env, root = null) {
  root ||= await fsp.mkdtemp(path.join(os.tmpdir(), 'tp-review-env-'))
  const keptPath = env.PATH || process.env.PATH || ''
  const home = path.join(root, 'home')
  const npmCache = path.join(root, 'npm-cache')
  const tmp = path.join(root, 'tmp')
  await Promise.all([fsp.mkdir(home, { recursive: true }), fsp.mkdir(npmCache, { recursive: true }), fsp.mkdir(tmp, { recursive: true })])
  return { PATH: keptPath, HOME: home, TMPDIR: path.join(root, 'tmp'), npm_config_cache: npmCache, npm_config_userconfig: path.join(home, '.npmrc'), GIT_CONFIG_NOSYSTEM: '1' }
}

export function validateReviewTarget(target, snapshots) {
  if (typeof target !== 'string' || !/^[a-z0-9-]{1,64}$/.test(target)) throw new Error('invalid reviewed target')
  const snapshot = (Array.isArray(snapshots) ? snapshots : []).find((item) => item?.taskKey === target)
  if (!snapshot || !/^[0-9a-f]{40}$/i.test(snapshot.sha) || !path.isAbsolute(snapshot.cwd || '')) throw new Error('reviewed target is not pinned')
  return snapshot
}

export function validateReviewPath(filePath) {
  if (typeof filePath !== 'string' || !filePath || filePath.length > 512 || path.posix.isAbsolute(filePath)) throw new Error('invalid review path')
  const normalized = path.posix.normalize(filePath)
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.split('/').some((part) => !part || part === '.')) throw new Error('invalid review path')
  return normalized
}

// Read the pinned Git blob, never the reviewer worktree.  git ls-tree refuses
// directories and symlinks before git show is allowed to materialize bytes.
export async function readReviewFile({ target, filePath, snapshots, maxBytes = 512 * 1024 } = {}) {
  const snapshot = validateReviewTarget(target, snapshots)
  const normalized = validateReviewPath(filePath)
  const cap = Number.isInteger(maxBytes) && maxBytes > 0 && maxBytes <= 512 * 1024 ? maxBytes : 512 * 1024
  const listed = await execFileAsync('git', ['-C', snapshot.cwd, 'ls-tree', '-z', snapshot.sha, '--', normalized], { encoding: 'buffer', maxBuffer: 1024 * 1024 })
  const record = Buffer.from(listed.stdout).toString('utf8').split('\0').filter(Boolean)[0] || ''
  const match = /^(100[0-7]{3}) blob ([0-9a-f]{40})\t(.+)$/.exec(record)
  if (!match || match[3] !== normalized) throw new Error('review file is not a pinned regular file')
  const shown = await execFileAsync('git', ['-C', snapshot.cwd, 'show', `${snapshot.sha}:${normalized}`], { encoding: 'buffer', maxBuffer: cap + 1 })
  const bytes = Buffer.from(shown.stdout)
  if (bytes.length > cap) throw new Error('review file exceeds byte limit')
  return { target, sha: snapshot.sha, path: normalized, content: bytes.toString('utf8'), bytes: bytes.length }
}

function boundedPush(parts, value) {
  const text = String(value || '')
  parts.push(text)
  let total = parts.reduce((n, part) => n + part.length, 0)
  while (total > OUTPUT_CAP && parts.length) total -= parts.shift().length
}

export async function killTree(child, signal = 'SIGTERM', { platform = process.platform, spawnImpl = spawn, taskkillTimeoutMs = 1_000 } = {}) {
  if (!child?.pid) return true
  if (platform === 'win32' && signal === 'SIGKILL') {
    // Windows has no process-group equivalent.  This is trusted-host parity,
    // not unescapable process-tree isolation. taskkill itself can hang on a
    // hostile/broken host, so race it: cleanup remains best-effort and the
    // review request always settles.
    return await new Promise((resolve) => {
      let done = false
      let timer = null
      const finish = (ok) => {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        resolve(ok)
      }
      try {
        const taskkill = spawnImpl('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
        taskkill.once('close', (code) => finish(code === 0))
        taskkill.once('error', () => finish(false))
        timer = setTimeout(() => { try { taskkill.kill?.() } catch {} finish(false) }, taskkillTimeoutMs)
      } catch { finish(false) }
    })
  }
  try { platform === 'win32' ? child.kill(signal) : process.kill(-child.pid, signal); return true } catch { try { return child.kill(signal) } catch { return false } }
}

export function runProcess(command, args, { cwd, env, timeoutMs = 120_000, killGraceMs = 250 } = {}) {
  return new Promise((resolve) => {
    const stdout = [], stderr = []
    let timedOut = false
    let settled = false
    let child
    let timer = null
    let forceTimer = null
    let settleTimer = null
    const settle = (code) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (forceTimer) clearTimeout(forceTimer)
      if (settleTimer) clearTimeout(settleTimer)
      resolve({ exitCode: Number.isInteger(code) ? code : null, stdout: stdout.join('').slice(-OUTPUT_CAP), stderr: stderr.join('').slice(-OUTPUT_CAP), timedOut })
    }
    try { child = spawn(command, args, { cwd, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] }) }
    catch (error) { stderr.push(String(error?.message || error)); settle(null); return }
    child.stdout.on('data', (value) => boundedPush(stdout, value))
    child.stderr.on('data', (value) => boundedPush(stderr, value))
    timer = setTimeout(() => {
      timedOut = true; void killTree(child)
      forceTimer = setTimeout(async () => {
        if (!await killTree(child, 'SIGKILL')) boundedPush(stderr, 'review check cleanup could not confirm process-tree termination')
        // SIGKILL is unconditional on POSIX, but a platform/process failure must
        // not leave the MCP call pending forever. A second best-effort kill then
        // settles the caller; the scratch finally block can run.
        settleTimer = setTimeout(() => {
          void killTree(child, 'SIGKILL')
          boundedPush(stderr, 'review check process did not report close after forced termination')
          settle(null)
        }, 1_000)
      }, killGraceMs)
    }, timeoutMs)
    child.once('error', (error) => boundedPush(stderr, error?.message || error))
    child.once('close', (code) => settle(code))
  })
}

export async function runReviewCheck({ target, checkId, snapshots, env = process.env, tmpdir = os.tmpdir(), timeoutMs } = {}) {
  const snapshot = validateReviewTarget(target, snapshots)
  const archiveDir = await fsp.mkdtemp(path.join(tmpdir, 'tp-review-'))
  const archive = path.join(archiveDir, 'source.tar')
  const scratch = path.join(archiveDir, 'tree')
  try {
    await fsp.mkdir(scratch)
    const archiveResult = await runProcess('git', ['-C', snapshot.cwd, 'archive', '--format=tar', `--output=${archive}`, snapshot.sha], { env: await reviewCheckEnv(env, archiveDir), timeoutMs: 15_000 })
    if (archiveResult.exitCode !== 0 || archiveResult.timedOut) return { pass: false, target, sha: snapshot.sha, command: ['git', 'archive'], exitCode: archiveResult.exitCode, ...archiveResult }
    const extract = await runProcess('tar', ['-xf', archive, '-C', scratch], { env: await reviewCheckEnv(env, archiveDir), timeoutMs: 15_000 })
    if (extract.exitCode !== 0 || extract.timedOut) return { pass: false, target, sha: snapshot.sha, command: ['tar', '-xf'], exitCode: extract.exitCode, ...extract }
    const spec = reviewCheckCommand(checkId)
    const result = await runProcess(spec.command, spec.args, { cwd: scratch, env: await reviewCheckEnv(env, archiveDir), timeoutMs })
    return { pass: result.exitCode === 0 && !result.timedOut, target, sha: snapshot.sha, command: [spec.command, ...spec.args], ...result }
  } finally { await fsp.rm(archiveDir, { recursive: true, force: true }) }
}
