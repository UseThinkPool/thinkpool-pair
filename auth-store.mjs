/* auth-store.mjs — account-mode credentials + per-session directory map for the
   thinkpool bridge. Files live under ~/.thinkpool-pair/ (chmod 600 for the token).
   - auth.json: the linked account's Supabase refresh token (rotated on each use).
   - dirs.json: per-MACHINE map of room code → absolute working directory, so one
     account bridge can run each session's terminals in its own repo.
   Phase 1 of the account-bridge spec (docs/specs/2026-06-16-account-bridge.md). */
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'

const DIR  = path.join(os.homedir(), '.thinkpool-pair')
const AUTH = path.join(DIR, 'auth.json')
const DIRS = path.join(DIR, 'dirs.json')
// served.json: per-room memory of the last real (non-home) directory a room was
// auto-served from. Distinct from dirs.json (explicit binds): this is learned, so a
// supervisor relaunched from $HOME still resumes each room in the repo it last ran in
// instead of falling back to the home folder (FVIHV1DE, 2026-06-30).
const SERVED = path.join(DIR, 'served.json')

function ensureDir() { try { fs.mkdirSync(DIR, { recursive: true }) } catch { /* noop */ } }

function writeAuthPayload(payload) {
  ensureDir()
  // ATOMIC write (2026-07-08): a crash/kill/kickstart mid-write must never leave a
  // truncated auth.json — an unparseable token file reads as "not linked" and bricks the
  // saved login (three bridge outages in two days, one from a restart landing mid-rotation).
  // Write a sibling temp file, fsync it to disk, then rename OVER auth.json — rename is
  // atomic on one filesystem, so any concurrent reader sees the whole old file or the whole
  // new one, never a half-written token. Supabase can recover the active token's
  // parent, but durable writes still matter across later rotations. Propagate
  // write failures so the caller can retain the replacement and retry saving.
  const tmp = `${AUTH}.tmp.${process.pid}.${Date.now()}`
  try {
    const fd = fs.openSync(tmp, 'w', 0o600)
    try { fs.writeSync(fd, JSON.stringify(payload)); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    fs.renameSync(tmp, AUTH)
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }) } catch { /* noop */ }
    throw error
  }
}

export function saveAuth(session) {
  if (!session?.refresh_token) return
  writeAuthPayload({
    refresh_token: session.refresh_token,
    access_token: session.access_token || null,
    // Unix SECONDS. Lets the bridge adopt the saved access token WITHOUT a refresh while
    // it's still comfortably valid (account.mjs F1) — every skipped rotation is one fewer
    // race window (and one fewer chance to be killed mid-rotation and brick the login).
    expires_at: session.expires_at || null,
    email: session.user?.email || session.email || null,
    savedAt: Date.now(),
  })
}
export function loadAuth() { try { return JSON.parse(fs.readFileSync(AUTH, 'utf8')) } catch { return null } }
// A historical failure flag is not proof that the current credentials are bad.
// Only a current server response can establish that; startup must try the login.
export function hasSavedAccountLogin(auth) { return !!auth?.refresh_token }
export function markAuthReconnectRequired(errorCode = null) {
  const current = loadAuth()
  if (!current?.refresh_token) return false
  writeAuthPayload({
    ...current,
    reconnect_required: true,
    reconnect_error_code: errorCode || null,
    reconnect_required_at: Date.now(),
  })
  return true
}
export function clearAuth() { try { fs.unlinkSync(AUTH) } catch { /* noop */ } }

export function loadDirs() { try { return JSON.parse(fs.readFileSync(DIRS, 'utf8')) } catch { return {} } }
export function bindDir(room, dir) {
  const d = loadDirs(); d[room] = dir
  ensureDir()
  try { fs.writeFileSync(DIRS, JSON.stringify(d, null, 2)) } catch { /* noop */ }
  return d
}
export function unbindDir(room) {
  const d = loadDirs(); delete d[room]
  try { fs.writeFileSync(DIRS, JSON.stringify(d, null, 2)) } catch { /* noop */ }
  return d
}

// Learned per-room serve directory (see SERVED note above). loadServed feeds the
// dir-resolution precedence; rememberServed records the dir a room was just served
// from so a later relaunch-from-home resumes it there rather than in $HOME.
export function loadServed() { try { return JSON.parse(fs.readFileSync(SERVED, 'utf8')) } catch { return {} } }
export function rememberServed(room, dir) {
  const d = loadServed(); if (!room || !dir || d[room] === dir) return d
  d[room] = dir
  ensureDir()
  try { fs.writeFileSync(SERVED, JSON.stringify(d, null, 2)) } catch { /* noop */ }
  return d
}

// Account-wide DEFAULT serve directory: new/unbound rooms auto-serve HERE instead of
// being refused from $HOME. Set once (CLI `set-default-dir <dir>`, or the web attach
// card). One dir for the common "I mostly work in one repo" case; per-room binds still
// override it. Stored as a plain path in ~/.thinkpool-pair/default-dir.
const DEFAULTDIR = path.join(DIR, 'default-dir')
export function loadDefaultDir() { try { const d = fs.readFileSync(DEFAULTDIR, 'utf8').trim(); return d || null } catch { return null } }
export function saveDefaultDir(dir) { ensureDir(); try { fs.writeFileSync(DEFAULTDIR, String(dir || '')) } catch { /* noop */ } return dir }
export function clearDefaultDir() { try { fs.unlinkSync(DEFAULTDIR) } catch { /* noop */ } }

// Zero-config default: Claude Code tracks every project directory you've worked in
// (~/.claude.json `projects`, with per-project session history under
// ~/.claude/projects/<path-with-slashes-as-dashes>). The MOST-RECENTLY-used real project
// dir is where you actually code — a great default for a new/unbound room, no setup. Skips
// $HOME, tmp, and worktree paths; ranks by the session-dir mtime (encode path forward only,
// never decode — the dash encoding is lossy for paths containing '-').
export function claudeRecentProjectDir() {
  try {
    const home = os.homedir()
    const conf = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'))
    const projRoot = path.join(home, '.claude', 'projects')
    const best = Object.keys(conf.projects || {})
      .filter((p) => p && p !== home && !p.startsWith('/private/tmp') && !p.startsWith('/tmp') && !p.includes('/.claude/') && fs.existsSync(p))
      .map((p) => { let mt = 0; try { mt = fs.statSync(path.join(projRoot, p.replace(/\//g, '-'))).mtimeMs } catch { /* no session dir */ } return { p, mt } })
      .sort((a, b) => b.mt - a.mt)[0]
    return best?.p || null
  } catch { return null }
}
