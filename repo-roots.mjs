// Repository catalog for lane placement. Every ordinary lane used to inherit the
// bridge process cwd, so a room serving ~/Projects/thinkpool opened EVERY lane
// inside thinkpool (its CLAUDE.md, hooks, memory) even when the task lived in
// ~/Projects/keylight, and the agent spent its first turns hunting for the repo
// (Max 2026-09-30). The catalog is discovered on the host, exposed to the room by
// NAME only, and resolved back to a directory here, so a person or an agent can
// say `/repo keylight` (or pass repo: 'keylight' to a terminal opener) and the
// lane's managed worktree is cut from that repository instead.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const MAX_REPOS = 64
const DEFAULT_SCAN_DIRS = ['Projects', 'projects', 'src', 'code', 'dev', 'repos', 'work']

function isGitRepo(dir, fsImpl) {
  try { return fsImpl.existsSync(path.join(dir, '.git')) } catch { return false }
}

// scanDirs: parents whose immediate children are candidate repos. TP_REPO_ROOTS
// (path-separator delimited) adds parents; the bridge cwd's own repo is always
// listed first so the current behavior stays the default.
export function discoverRepoRoots({ cwd = process.cwd(), homeDir = os.homedir(), extraDirs = null, fsImpl = fs, env = process.env } = {}) {
  const out = []
  const seen = new Set()
  const add = (dir) => {
    const abs = path.resolve(dir)
    if (seen.has(abs) || !isGitRepo(abs, fsImpl)) return
    seen.add(abs)
    out.push({ name: path.basename(abs), dir: abs })
  }
  add(cwd)
  const fromEnv = String(env?.TP_REPO_ROOTS || '').split(path.delimiter).map((s) => s.trim()).filter(Boolean)
  const parents = [
    ...(Array.isArray(extraDirs) ? extraDirs : []),
    ...fromEnv,
    ...DEFAULT_SCAN_DIRS.map((name) => path.join(homeDir, name)),
    homeDir,
  ]
  for (const parent of parents) {
    let names = []
    try { names = fsImpl.readdirSync(parent, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name) } catch { continue }
    for (const name of names.sort()) {
      if (out.length >= MAX_REPOS) return out
      add(path.join(parent, name))
    }
  }
  return out
}

export function repoNames(repos) {
  return (Array.isArray(repos) ? repos : []).map((r) => r.name)
}

// A choice is a catalog NAME (case-insensitive, unique) or an exact catalog path.
// Anything else is refused — a room member never gets to point a lane at an
// arbitrary host directory.
export function resolveRepoChoice(input, repos) {
  const wanted = String(input || '').trim()
  const list = Array.isArray(repos) ? repos : []
  if (!wanted) return { error: 'name a repository' }
  const byPath = list.find((r) => r.dir === path.resolve(wanted))
  if (byPath) return { repo: byPath }
  const lower = wanted.toLowerCase()
  const exact = list.filter((r) => r.name.toLowerCase() === lower)
  if (exact.length === 1) return { repo: exact[0] }
  if (exact.length > 1) return { error: `"${wanted}" matches ${exact.length} repositories; use the full path` }
  const partial = list.filter((r) => r.name.toLowerCase().includes(lower))
  if (partial.length === 1) return { repo: partial[0] }
  const hint = list.length ? ` Known: ${repoNames(list).join(', ')}` : ' No repositories were discovered on this machine.'
  return { error: `no repository named "${wanted}".${hint}` }
}
