// thinkpool Flow — S5 adversarial reviewer tool-call gate.
//
// Pure decision function: given a reviewer lane's tool call, decide whether to allow or
// deny it. No fs side-effects except realpathSync (injectable via _realpath for tests).
//
// Spec: docs/specs/2026-06-30-flow-build-s5-reviewer-writeblock.md (S5, slice 1).
//
// Rules:
//   READ-ONLY tools (Read, Grep, Glob, LS, …) → ALLOW (always)
//   Edit / Write / NotebookEdit → structural path check against sliceRoot:
//     • file_path resolves under sliceRoot AND is NOT verdictFile → DENY
//     • file_path IS verdictFile (FLOW_REVIEW.json) → ALLOW (unless it symlinks into slice)
//   Bash → ALLOW by default (reviewer MUST run tests); DENY on write-to-slice heuristics
//   Unknown tools → DENY (conservative; add to READ_ONLY_TOOLS if truly non-mutating)
//
// Path-robustness:
//   • '..' traversal: caught by path.resolve() normalization.
//   • Absolute-escape: caught by path.resolve() normalization.
//   • Symlink escape: caught by realpathSync() (injectable for tests). A write whose REAL
//     resolved path lands under sliceRoot is denied even through a symlink.
//   • Symlinked verdictFile pointing into the slice is denied.
//   • Both canonical (realpathSync) and input (path.resolve) forms of sliceRoot are checked
//     to handle cases where sliceRoot itself is a symlink (e.g. macOS /tmp → /private/tmp).
//
// BASH LIMITATION: Bash write-detection is HEURISTIC (best-effort pattern matching), unlike
// Edit/Write/NotebookEdit which have a structural file_path field. Shell quoting, variable
// expansion, heredocs, subshells, and aliases can bypass these patterns. The reviewer prompt
// already instructs it not to modify the slice; this gate is a structural backstop for the
// common cases, not a complete shell parser. If precise Bash blocking is required, use a
// wrapper that translates shell commands into structured tool calls.
//
// ACCEPTED LIMITATIONS (do not add fragile parsers for these):
//   • python3 -c '...' / node -e '...' inline scripts: scripted writes embedded in string
//     literals are not parsed — detecting them reliably requires a full language parser.
//   • bare `git commit` / `git add .` with no explicit slice path: the gate detects git
//     mutations only when sliceRoot appears literally in the command (via -C flag or path
//     arg). A bare git command that relies on cwd is NOT caught by this heuristic.
//   REAL MITIGATION: the reviewer lane runs in its OWN git worktree (not the slice's).
//   Bare cwd-relative git mutations and inline scripted writes therefore affect the
//   reviewer's worktree, not the slice. The wiring layer that provisions the reviewer lane
//   MUST guarantee this worktree isolation — this gate cannot substitute for it.

import { realpathSync as nodeRealpathSync, readlinkSync, lstatSync } from 'node:fs'
import path from 'node:path'

// ── Tool classification ───────────────────────────────────────────────────────

// Tools that cannot mutate files — always allowed for a reviewer.
const READ_ONLY_TOOLS = new Set([
  'Read', 'Grep', 'Glob', 'LS',
  // Other non-mutating Claude Code tools:
  'WebFetch', 'WebSearch', 'Search', 'TodoRead', 'Explore',
])

// Tools that write files — must have file_path checked before allowing.
const FILE_WRITE_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit'])

// Git subcommands that mutate the working tree.
const GIT_MUTATING_RE = /\b(?:add|commit|apply|checkout|reset|revert|rm|clean|merge|rebase|cherry-pick|stash)\b/

// Shell commands that write to a path positional argument (HEURISTIC — see BASH LIMITATION).
// cp and mv are handled separately via CP_MV_RE — only their DESTINATION is checked,
// so that reading FROM the slice (e.g. cp /slice/f /tmp/x) is allowed.
const BASH_WRITE_CMD_RE = /\b(?:rm|tee|truncate|dd|install)\b/

// cp/mv require destination-aware analysis — see _assessBashCommand.
const CP_MV_RE = /\b(?:cp|mv)\b/

// sed in-place edit.
const SED_INPLACE_RE = /\bsed\b[^|;]*-i\b/

// ── reviewGateDecision ────────────────────────────────────────────────────────

/**
 * Decide whether a reviewer lane's tool call is allowed.
 *
 * @param {object} opts
 * @param {string}   opts.toolName     Tool name ('Read', 'Write', 'Bash', …).
 * @param {object}  [opts.input]       Tool input (e.g. { file_path } or { command }).
 * @param {string}   opts.sliceRoot    Absolute path of the directory tree under review.
 * @param {string}  [opts.verdictFile] Absolute path where reviewer writes FLOW_REVIEW.json.
 *                                     Writes to this exact path are ALLOWED unless it
 *                                     symlinks back into sliceRoot.
 * @param {function}[opts._realpath]   Injectable realpathSync (default: node:fs realpathSync).
 * @returns {{ allow: boolean, reason: string }}
 */
export function reviewGateDecision ({
  toolName,
  input = {},
  sliceRoot,
  verdictFile,
  _realpath = nodeRealpathSync,
}) {
  if (!sliceRoot) {
    return { allow: false, reason: 'sliceRoot not provided — gate cannot assess containment; denied' }
  }

  // Resolve both forms of sliceRoot so comparisons work whether or not sliceRoot is
  // itself a symlink (e.g. macOS /tmp → /private/tmp).
  const inputSliceRoot = path.resolve(sliceRoot)
  let canonicalSliceRoot
  try {
    canonicalSliceRoot = _realpath(sliceRoot)
  } catch {
    canonicalSliceRoot = inputSliceRoot
  }

  // ── READ-ONLY TOOLS ───────────────────────────────────────────────────
  if (READ_ONLY_TOOLS.has(toolName)) {
    return { allow: true, reason: `${toolName} is a read-only tool — allowed` }
  }

  // ── FILE WRITE TOOLS ──────────────────────────────────────────────────
  if (FILE_WRITE_TOOLS.has(toolName)) {
    const filePath = input.file_path
    if (!filePath) {
      return {
        allow: false,
        reason: `${toolName} has no file_path — cannot assess containment; denied conservatively`,
      }
    }
    return _assessFilePath({
      filePath, toolName,
      inputSliceRoot, canonicalSliceRoot,
      verdictFile, _realpath,
    })
  }

  // ── BASH ──────────────────────────────────────────────────────────────
  if (toolName === 'Bash') {
    const cmd = typeof input.command === 'string' ? input.command : ''
    return _assessBashCommand({ cmd, inputSliceRoot, canonicalSliceRoot })
  }

  // ── UNKNOWN TOOLS ─────────────────────────────────────────────────────
  // Conservative default: deny unknown tools — they may be mutating.
  // To allow a new read-only tool, add it to READ_ONLY_TOOLS above.
  return {
    allow: false,
    reason: `Unknown tool "${toolName}" — denied by default (not in READ_ONLY_TOOLS; add if truly read-only)`,
  }
}

// ── _assessFilePath ───────────────────────────────────────────────────────────

function _assessFilePath ({
  filePath, toolName,
  inputSliceRoot, canonicalSliceRoot,
  verdictFile, _realpath,
}) {
  const resolved = path.resolve(filePath)

  // Is this a write to the verdictFile (FLOW_REVIEW.json)?
  if (verdictFile) {
    const resolvedVerdict = path.resolve(verdictFile)
    if (resolved === resolvedVerdict) {
      // B4 fix: check resolved path FIRST — before any symlink/realpath logic.
      // If verdictFile's resolved path is inside sliceRoot, deny regardless of whether
      // the file exists yet. The old ENOENT catch path ("no symlink possible; allow")
      // was the hole: a non-existent verdictFile inside sliceRoot slipped through.
      if (_isUnder(resolvedVerdict, canonicalSliceRoot) || _isUnder(resolvedVerdict, inputSliceRoot)) {
        return {
          allow: false,
          reason: `verdictFile "${verdictFile}" resolves inside sliceRoot — denied`,
        }
      }
      // Secondary check: deny if an existing verdictFile is a symlink INTO the slice.
      // (Handles indirect containment via symlinks that point inside sliceRoot.)
      try {
        const realVerdict = _realpath(verdictFile)
        if (_isUnder(realVerdict, canonicalSliceRoot) || _isUnder(realVerdict, inputSliceRoot)) {
          return {
            allow: false,
            reason: `verdictFile "${verdictFile}" is a symlink resolving to "${realVerdict}" inside sliceRoot — denied`,
          }
        }
      } catch {
        // verdictFile doesn't exist yet — realpathSync(verdictFile) threw ENOENT.
        // That does NOT prove "no symlink possible": a symlinked ANCESTOR directory (or a
        // dangling symlink named FLOW_REVIEW.json) can still resolve the write into the slice.
        // Realpath the nearest EXISTING ancestor and re-check containment of the full target.
        const realAncestor = _realpathNearestAncestor(resolvedVerdict, _realpath)
        if (realAncestor && (_isUnder(realAncestor, canonicalSliceRoot) || _isUnder(realAncestor, inputSliceRoot))) {
          return {
            allow: false,
            reason: `verdictFile "${verdictFile}" resolves (via a symlinked path component) to "${realAncestor}" inside sliceRoot — denied`,
          }
        }
      }
      return { allow: true, reason: `write to verdictFile (${path.basename(verdictFile)}) — allowed` }
    }
  }

  // Not the verdictFile. Check whether the write target lands inside the slice.

  // 1. String-level check — catches '..' traversal and absolute paths into sliceRoot.
  if (_isUnder(resolved, canonicalSliceRoot) || _isUnder(resolved, inputSliceRoot)) {
    return {
      allow: false,
      reason: `${toolName} to "${filePath}" (resolved: "${resolved}") is inside sliceRoot — denied`,
    }
  }

  // 2. Realpath check — catches symlinks whose TARGET is inside sliceRoot.
  try {
    const real = _realpath(filePath)
    if (_isUnder(real, canonicalSliceRoot) || _isUnder(real, inputSliceRoot)) {
      return {
        allow: false,
        reason: `${toolName} to "${filePath}" symlinks to "${real}" inside sliceRoot — denied`,
      }
    }
  } catch {
    // ENOENT — the file (or a component of it) doesn't exist yet, so realpathSync(filePath)
    // threw before it could follow any symlinked ANCESTOR directory. Step 1 only normalized
    // '..' — it did NOT resolve a symlinked path component (e.g. scratch/link → sliceRoot,
    // then Write scratch/link/PWNED.js lands in the slice). Realpath the nearest EXISTING
    // ancestor, re-join the un-created tail, and re-check containment.
    const realAncestor = _realpathNearestAncestor(resolved, _realpath)
    if (realAncestor && (_isUnder(realAncestor, canonicalSliceRoot) || _isUnder(realAncestor, inputSliceRoot))) {
      return {
        allow: false,
        reason: `${toolName} to "${filePath}" resolves (via a symlinked path component) to "${realAncestor}" inside sliceRoot — denied`,
      }
    }
  }

  return { allow: true, reason: `${toolName} to "${filePath}" is outside sliceRoot — allowed` }
}

// ── _realpathNearestAncestor ────────────────────────────────────────────────────
// For a target path that does NOT fully exist (realpathSync threw ENOENT), walk UP to the
// nearest existing ancestor directory, realpath-resolve THAT (following any symlinked
// component), then re-join the remaining un-created tail. The returned absolute path is what
// the write would ACTUALLY land on once created — which is what containment must be tested
// against. Returns null only if even the filesystem root can't be resolved (never expected).
function _realpathNearestAncestor (resolved, _realpath) {
  // If the LEAF itself is a symlink (existing but DANGLING — its target doesn't exist, so
  // realpathSync(resolved) threw), follow the link one hop and resolve from THERE. This is the
  // dangling-verdict-symlink case: scratch/FLOW_REVIEW.json → <sliceRoot>/evil.js. path.resolve
  // does NOT follow symlinks, so without this the write's true landing spot is invisible.
  try {
    if (lstatSync(resolved).isSymbolicLink()) {
      const linkTarget = readlinkSync(resolved)
      const absTarget = path.isAbsolute(linkTarget)
        ? linkTarget
        : path.resolve(path.dirname(resolved), linkTarget)
      // Recurse: the target may itself be non-existent / chained through more symlinks.
      try {
        return _realpath(absTarget)
      } catch {
        return _realpathNearestAncestor(absTarget, _realpath)
      }
    }
  } catch {
    // lstat failed — leaf doesn't exist at all; fall through to ancestor walk below.
  }

  let ancestor = path.dirname(resolved)
  const tail = [path.basename(resolved)]
  // Walk up until an ancestor resolves, or we hit the root (dirname is a fixed point).
  while (true) {
    try {
      const realAncestor = _realpath(ancestor)
      return path.join(realAncestor, ...tail.reverse())
    } catch {
      const parent = path.dirname(ancestor)
      if (parent === ancestor) return null // reached root without resolving — give up
      tail.push(path.basename(ancestor))
      ancestor = parent
    }
  }
}

// ── _assessBashCommand ────────────────────────────────────────────────────────
// HEURISTIC — see BASH LIMITATION comment at top of file.

function _assessBashCommand ({ cmd, inputSliceRoot, canonicalSliceRoot }) {
  // Returns true if `str` (a path extracted from the command) resolves under sliceRoot.
  function inSlice (str) {
    if (!str) return false
    const abs = path.isAbsolute(str) ? str : path.resolve(str)
    return _isUnder(abs, canonicalSliceRoot) || _isUnder(abs, inputSliceRoot)
  }

  // Returns true if either form of sliceRoot appears literally in the command string.
  // Used for commands that embed the target path as a positional argument.
  function cmdContainsSlice () {
    return cmd.includes(canonicalSliceRoot) || cmd.includes(inputSliceRoot)
  }

  // ── Output redirection (> or >>) into sliceRoot ───────────────────────
  // HEURISTIC: misses paths with spaces and shell variable expansion.
  // Negative lookbehind excludes '<' so '<<' (heredoc) and '<>' (r/w) are not
  // misread as write redirections.
  // Group 1: optional surrounding quote char; group 2: the path (stripped of quotes).
  // This catches both `> /slice/f` (unquoted) and `> "/slice/f"` / `> '/slice/f'` (D1/D2).
  const redirRe = /(?<![<])>+\s*(['"]?)([^\s;|&'"]+)\1/g
  let m
  while ((m = redirRe.exec(cmd)) !== null) {
    if (inSlice(m[2])) {
      return {
        allow: false,
        reason: `Bash output redirection to "${m[2]}" targets sliceRoot — denied`,
      }
    }
  }

  // ── git mutating commands targeting sliceRoot ─────────────────────────
  if (/\bgit\b/.test(cmd) && GIT_MUTATING_RE.test(cmd)) {
    // Explicit -C flag: `git -C <dir> <verb>`
    const cwdMatch = cmd.match(/-C\s+(['"]?)([^\s'"]+)\1/)
    if (cwdMatch) {
      const cwdArg = cwdMatch[2]
      if (inSlice(cwdArg)) {
        return {
          allow: false,
          reason: `Bash "git -C ${cwdArg} ..." targets sliceRoot — denied`,
        }
      }
    }
    // Fallback: sliceRoot path appears anywhere in a mutating git command.
    if (cmdContainsSlice()) {
      return { allow: false, reason: 'Bash git mutating command references sliceRoot — denied' }
    }
  }

  // ── cp/mv: only deny when DESTINATION (last positional arg) is inside sliceRoot ──
  // C5 fix: the old approach (cmdContainsSlice) wrongly denied `cp /slice/f /tmp/x`
  // because sliceRoot appeared as the SOURCE. Only the destination can cause a write.
  if (CP_MV_RE.test(cmd)) {
    const tokens = cmd.trim().split(/\s+/)
    // Skip the verb (i=0) and option flags; remaining tokens are positional path args.
    const pathArgs = tokens.filter((t, i) => i > 0 && !t.startsWith('-'))
    const dest = pathArgs[pathArgs.length - 1]
    if (dest && inSlice(dest)) {
      const verb = (cmd.match(CP_MV_RE) || [''])[0]
      return {
        allow: false,
        reason: `Bash "${verb}" destination "${dest}" targets sliceRoot — denied`,
      }
    }
  }

  // ── rm / tee / truncate / dd / install targeting sliceRoot ──
  if (BASH_WRITE_CMD_RE.test(cmd) && cmdContainsSlice()) {
    const verb = (cmd.match(BASH_WRITE_CMD_RE) || [''])[0]
    return {
      allow: false,
      reason: `Bash write command "${verb}" references sliceRoot — denied`,
    }
  }

  // ── sed -i targeting sliceRoot ────────────────────────────────────────
  if (SED_INPLACE_RE.test(cmd) && cmdContainsSlice()) {
    return { allow: false, reason: 'Bash "sed -i" references sliceRoot — denied' }
  }

  return { allow: true, reason: 'Bash command allowed (no write-to-slice pattern detected)' }
}

// ── reviewGatePreToolDecision ───────────────────────────────────────────────────
// S5 (slice 1b) — the LIVE PreToolUse wiring seam. Lives HERE (not in claude-session.mjs)
// so it stays SDK-free and unit-testable: claude-session.mjs pulls the Claude Agent SDK at
// module load, which isn't resolvable in the test env. The PreToolUse hook imports and calls
// this; the integration test imports it directly.
//
// `reviewGate` is a per-review-lane closure (bridge.mjs folds reviewGateDecision over the
// reviewed slices' worktree roots); it is NULL on builder lanes. Returns:
//   • null       → fall through to the normal permission path (read / run-test / verdict).
//   • deny payload → a terminal PreToolUse `permissionDecision: 'deny'` the hook returns
//                    immediately — BEFORE the auto-allow/bypass path, so the block is
//                    structural even in the lane's bypassPermissions mode.
// A throwing reviewGate fails CLOSED (deny) — never a silent allow. Builder lanes
// (reviewGate=null) always return null here → their toolset is UNCHANGED.
export function reviewGatePreToolDecision ({ reviewGate, toolName, toolInput }) {
  if (!reviewGate) return null
  let g = null
  try {
    g = reviewGate({ toolName, input: toolInput })
  } catch (e) {
    g = { allow: false, reason: `review gate error — denied: ${e?.message || e}` }
  }
  if (g && g.allow === false) {
    return {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: `Blocked (Flow review lane): ${g.reason} You REVIEW the slice — you do not edit it. Read it, run it to reproduce acceptance, then emit your verdict by Writing FLOW_REVIEW.json.`,
      },
    }
  }
  return null
}

// ── helpers ───────────────────────────────────────────────────────────────────

// Returns true if `filePath` equals `dir` OR is strictly inside it.
function _isUnder (filePath, dir) {
  return filePath === dir || filePath.startsWith(dir + path.sep)
}
