// Lifecycle for ordinary bridge-created terminal worktrees. Deletion authority
// is the persisted managedWorktree record, never a lane's arbitrary cwd.
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'

const LOCAL_ENV_FILES = ['.env.local', '.env.development.local']

// ── git binary health (2026-09-30) ──────────────────────────────────────────
// On a Mac, /usr/bin/git is an Xcode shim that dies with "You have not agreed to
// the Xcode license agreements" after every Xcode update. Every lane's first
// `git status` then fails, worktrees can't be cut, and fetches die silently — so
// lanes branched from a months-stale origin/main without anyone noticing. Probe
// once, fall back to a real git when the shim is broken, and expose the verdict
// so the bridge can tell the room what to run.
const GIT_FALLBACKS = ['/Library/Developer/CommandLineTools/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git']
let gitState = null

function firstLine(error) {
  const text = String(error?.stderr || error?.message || error || '').trim()
  return text.split('\n').map((l) => l.trim()).find(Boolean) || 'unknown git error'
}

export function gitHealth({ probe = null, fsImpl = fs, reset = false } = {}) {
  if (gitState && !reset) return gitState
  const run = probe || ((bin) => execFileSync(bin, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 10_000 }))
  let firstError = null
  for (const bin of ['git', ...GIT_FALLBACKS.filter((p) => { try { return fsImpl.existsSync(p) } catch { return false } })]) {
    try {
      run(bin)
      gitState = { ok: true, binary: bin, reason: firstError ? `PATH git is broken (${firstError}); using ${bin}` : null }
      return gitState
    } catch (error) { firstError ??= firstLine(error) }
  }
  gitState = { ok: false, binary: 'git', reason: firstError || 'git not found' }
  return gitState
}

export function fetchUpstream({ root, git = runGit } = {}) {
  try { git(['fetch', '--prune', '--quiet', 'origin'], root); return { ok: true } }
  catch (error) { return { ok: false, reason: firstLine(error) } }
}

// Bring the bridge checkout's default branch up to origin when that is provably
// safe: on `branch`, no tracked changes, fast-forward only. Anything else is
// reported, never forced. This is the "why is the checkout always 2,500 commits
// behind" fix: nothing on the host pulled unless a person ran `tp`.
export function fastForwardCheckout({ cwd, branch = 'main', git = runGit } = {}) {
  let root = ''
  try { root = String(git(['rev-parse', '--show-toplevel'], cwd) || '').trim() } catch { return { skipped: 'not a git repository' } }
  if (!root) return { skipped: 'not a git repository' }
  let current = ''
  try { current = String(git(['rev-parse', '--abbrev-ref', 'HEAD'], root) || '').trim() } catch { return { skipped: 'no HEAD' } }
  if (current !== branch) return { skipped: `on ${current || 'detached HEAD'}, not ${branch}` }
  const fetched = fetchUpstream({ root, git })
  if (!fetched.ok) return { skipped: `fetch failed: ${fetched.reason}` }
  let behind = 0
  try { behind = Number(String(git(['rev-list', '--count', `HEAD..origin/${branch}`], root) || '0').trim()) || 0 } catch { return { skipped: `no origin/${branch}` } }
  if (!behind) return { behind: 0, forwarded: false }
  let dirty = ''
  try { dirty = String(git(['status', '--porcelain', '--untracked-files=no'], root) || '').trim() } catch { return { behind, forwarded: false, reason: 'could not read status' } }
  if (dirty) return { behind, forwarded: false, reason: 'tracked changes present' }
  try { git(['merge', '--ff-only', '--quiet', `origin/${branch}`], root); return { behind, forwarded: true } }
  catch (error) { return { behind, forwarded: false, reason: firstLine(error) } }
}

// Git deliberately omits local env files from worktrees. That is correct for
// version control but wrong for an isolated lane that must build/preview the
// same app as the main checkout: Vite otherwise compiles `undefined` public
// client config and the preview dies before React mounts. Link, never copy, the
// main checkout's existing ignored env files. Missing files are a clean no-op.
export function linkLocalEnvIntoWorktree({ root, dir, fsImpl = fs } = {}) {
  const linked = []
  for (const name of LOCAL_ENV_FILES) {
    const source = path.join(root, name)
    const target = path.join(dir, name)
    try {
      if (!fsImpl.existsSync?.(source) || fsImpl.existsSync?.(target)) continue
      fsImpl.symlinkSync?.(source, target)
      linked.push(name)
    } catch { /* local env is optional; worktree creation must still succeed */ }
  }
  return linked
}

export function createManagedLaneWorktree({ terminalId, cwd = process.cwd(), baseSha = null, git = runGit, fsImpl = fs, fetch = true, onUpstream = null } = {}) {
  const id = String(terminalId || '')
  const short = id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8)
  if (!short) throw new Error('terminal id required for managed worktree')
  const root = String(git(['rev-parse', '--show-toplevel'], cwd) || '').trim()
  if (!root) throw new Error('not a git repository')
  const dir = path.join(root, '.thinkpool', 'worktrees', `terminal-${short}`)
  const branch = `thinkpool/terminal/${short}`
  // A checkpoint branch is deliberately not allowed to inherit the ordinary
  // lane default (origin/main). Its source SHA was proved by the bridge before
  // this helper is called, then verified again against this repository.
  // An ordinary lane branches from origin/HEAD — which is only as fresh as the last
  // fetch. Nothing else on the host fetches, so refresh it here (best-effort, bounded;
  // a failure is reported through onUpstream and the lane still opens on the last
  // known upstream).
  if (baseSha == null && fetch) {
    const upstream = fetchUpstream({ root, git })
    try { onUpstream?.(upstream) } catch { /* reporting is optional */ }
  }
  const base = baseSha == null ? resolveLaneBase({ root, git }) : resolveExactBase({ root, baseSha, git })
  fsImpl.mkdirSync(path.dirname(dir), { recursive: true })
  git(['worktree', 'add', '-b', branch, dir, base], root)
  linkLocalEnvIntoWorktree({ root, dir, fsImpl })
  return { terminalId: id, root, dir, branch, ...(baseSha == null ? {} : { baseSha: base }) }
}

function resolveExactBase({ root, baseSha, git }) {
  const requested = String(baseSha || '').trim().toLowerCase()
  if (!/^[a-f0-9]{40}$/.test(requested)) throw new Error('exact base SHA required for checkpoint branch')
  let resolved = ''
  try { resolved = String(git(['rev-parse', '--verify', `${requested}^{commit}`], root) || '').trim().toLowerCase() } catch { /* fail closed below */ }
  if (resolved !== requested) throw new Error('checkpoint base SHA is unavailable in this repository')
  return requested
}

// Ordinary lanes should start from the repository's upstream default branch, not
// whichever parked/stale branch happens to be checked out in the bridge process.
// Repositories without a remote remain useful: fall back through conventional local
// defaults and finally HEAD.
function resolveLaneBase({ root, git }) {
  for (const candidate of ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master', 'HEAD']) {
    try {
      const resolved = String(git(['rev-parse', '--verify', '--quiet', candidate], root) || '').trim()
      if (resolved) return candidate
    } catch { /* try the next base */ }
  }
  return 'HEAD'
}

export function removeManagedLaneWorktree({ terminalId, managedWorktree, git = runGit } = {}) {
  const id = String(terminalId || '')
  const rec = managedWorktree && typeof managedWorktree === 'object' ? managedWorktree : null
  if (!id || !rec || rec.terminalId !== id) return { removed: false, reason: 'not managed by this terminal' }

  const root = path.resolve(String(rec.root || ''))
  const dir = path.resolve(String(rec.dir || ''))
  const branch = String(rec.branch || '')
  const ownedRoot = path.join(root, '.thinkpool', 'worktrees')
  const short = id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8)
  if (!root || dir === ownedRoot || !dir.startsWith(ownedRoot + path.sep)) return { removed: false, reason: 'path outside managed worktrees' }
  if (!short || !path.basename(dir).includes(short) || !branch.startsWith(`thinkpool/terminal/${short}`)) return { removed: false, reason: 'ownership marker mismatch' }

  try { git(['worktree', 'remove', dir, '--force'], root) } catch { /* already absent */ }
  try { git(['branch', '-D', branch], root) } catch { /* already absent */ }
  return { removed: true, dir, branch }
}

function runGit(args, cwd) {
  return execFileSync(gitHealth().binary, args, {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
}
