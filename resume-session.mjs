// Which session id a query re-create (model switch, stall replay) should resume.
//
// persistedSessionId wins: a completed turn proved it is on disk. Without one, the
// LIVE id is still resumable when its transcript file exists. That second branch is
// the 2026-09-30 fix: a lane whose only turn was aborted never had a success, so
// persistedSessionId was still null and the /model re-create launched with NO resume
// at all (Max, sid 702a2c52 → fresh e5eb6fb9, "This message doesn't give me prior
// context"). A forked id that was never written (the 2026-07-02 "No conversation
// found" case) has no file and falls through to null exactly as before.
//
// Claude Code keys the transcript folder by the cwd's REAL path (/tmp → /private/tmp
// on macOS), so probe both the literal cwd slug and the realpath slug.
import fs from 'node:fs'
import { transcriptPath } from './transcript-sanitize.mjs'

export function transcriptCandidates(cwd, sessionId, { realpath = fs.realpathSync } = {}) {
  const base = cwd || process.cwd()
  const out = [transcriptPath(base, sessionId)]
  try {
    const real = realpath(base)
    if (real && real !== base) out.push(transcriptPath(real, sessionId))
  } catch { /* unresolvable cwd: the literal slug is the only candidate */ }
  return out
}

export function pickResumeSessionId({ persistedSessionId, sessionId, cwd, exists = fs.existsSync, realpath = fs.realpathSync } = {}) {
  if (persistedSessionId) return persistedSessionId
  if (!sessionId) return null
  try { return transcriptCandidates(cwd, sessionId, { realpath }).some((p) => exists(p)) ? sessionId : null } catch { return null }
}
