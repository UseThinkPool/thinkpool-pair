/* serve-dir.mjs — decide which working directory the account supervisor serves a
   room from, and REFUSE the home-directory trap.

   Why this exists (FVIHV1DE, 2026-06-30): the supervisor auto-serves an unbound room
   from its own launch dir (DEFAULT_DIR = process.cwd()). When the supervisor is
   relaunched from $HOME instead of the repo, every unbound room is served from $HOME.
   That silently breaks two things:
     1. The agent's cwd becomes ~, so the Claude SDK (which keys a session's transcript
        by project directory) can't find the session that was created under the real
        repo → resume fails → the agent is BLIND to its own history (the UI still replays
        the persisted thinkpool log, so "I see the chat but the agent can't").
     2. The room's repo label is basename(cwd) = your home folder name ("max"/"conrad")
        instead of "thinkpool" / a branch.
   Loud refusal beats silent context corruption. Precedence:
     explicit bind  >  last-served memory  >  the supervisor's launch dir
   and an UNBOUND, never-served room is refused when the launch dir IS $HOME.
   Pure (no fs/process) so it unit-tests without spawning bridges. */
import path from 'node:path'

const samePath = (a, b) => {
  try { return !!a && !!b && path.resolve(a) === path.resolve(b) } catch { return false }
}

// Returns { dir, refuse, reason, fromDefault }.
//  - dir:        the directory to serve from (even when refusing, for the message)
//  - refuse:     true → do NOT serve; warn the user to bind instead
//  - reason:     'home' | 'none' when refusing
//  - fromDefault:true → resolved to the supervisor's launch dir with no bind/memory
//                (the caller should remember it after a successful serve, so a later
//                 relaunch-from-home resumes the room from this same repo)
export function resolveServeDir({ bound, remembered, defaultDir, home } = {}) {
  const pick = bound || remembered || defaultDir || null
  if (!pick) return { dir: null, refuse: true, reason: 'none' }
  // Only the AUTO path (no explicit bind, no remembered dir) is guarded — if a person
  // deliberately bound a room to their home dir, that's their call, honour it.
  if (!bound && !remembered && samePath(pick, home)) {
    return { dir: pick, refuse: true, reason: 'home' }
  }
  return { dir: pick, refuse: false, fromDefault: !bound && !remembered }
}
