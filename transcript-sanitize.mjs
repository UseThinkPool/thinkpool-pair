/* ─────────────────────────────────────────────────────────────
   transcript-sanitize.mjs — heal cross-provider tool blocks in a
   Claude Code transcript before the SDK replays it.

   THE BUG IT PREVENTS (failure: feedback_bridge_provider_swap_srvtoolu):
   When a room runs on a non-Anthropic provider (Z.ai GLM, any
   OpenAI-compatible endpoint), Claude Code persists that provider's
   custom server-side tools into the transcript as `server_tool_use`
   blocks — but with that provider's tool ids/names (e.g. an OpenAI
   `call_<hex>` id, a name like `webReader` / `analyze_image`). Swap the
   provider back to `anthropic` and the next turn replays the whole
   transcript; Anthropic STRICTLY validates server_tool_use blocks and
   400s on the first illegal one:
     messages.N.content.M.server_tool_use.id:   String should match '^srvtoolu_…'
     messages.N.content.M.server_tool_use.name: Input should be 'web_search', …
   The room is then wedged — every send re-hits message N and fails.

   THE FIX: reclassify each illegal block from `server_tool_use` to a
   plain `tool_use`. Anthropic only enforces the id-pattern and the
   name-enum on SERVER tools; a regular tool_use replays with ANY id and
   ANY name (the transcript's own `call_*` client tools — Bash, Edit,
   WebSearch — prove this; they never error). The block keeps its id, so
   it stays paired with its existing tool_result. This clears BOTH the
   id and the name error in one move and is the universally-valid form,
   so it's safe to run regardless of which provider wrote the history.

   NB: do NOT "fix" this by renaming the id to `srvtoolu_…` — that leaves
   the bogus tool NAME, so the name-enum error survives and the room
   stays stuck. (That half-fix is the documented trap.)

   Idempotent, crash-safe (atomic rename), and a cheap string pre-check
   means it's a no-op on clean transcripts. Never throws into the caller.
   ───────────────────────────────────────────────────────────── */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Anthropic's real server-tool names. A `server_tool_use` block whose name
// is NOT in this set came from another provider and must be reclassified.
const ANTHROPIC_SERVER_TOOLS = new Set([
  'web_search',
  'web_fetch',
  'code_execution',
  'bash_code_execution',
  'text_editor_code_execution',
  'tool_search_tool_regex',
  'tool_search_tool_bm25',
])

const STU_MARKER = '"server_tool_use"'
const TR_MARKER = '"tool_result"'
const TU_MARKER = '"tool_use"' // matches "type":"tool_use" but NOT "server_tool_use" or "tool_use_id"

/**
 * Resolve a session's transcript path the same way Claude Code names it:
 * ~/.claude/projects/<cwd with [/\.:] → '-'>/<sessionId>.jsonl
 */
export function transcriptPath(cwd, sessionId) {
  const slug = path.resolve(cwd || process.cwd()).replace(/[/\\.:]/g, '-')
  return path.join(os.homedir(), '.claude', 'projects', slug, `${sessionId}.jsonl`)
}

// Flip illegal server_tool_use blocks in one content array. Returns count flipped.
function fixContent(content) {
  if (!Array.isArray(content)) return 0
  let n = 0
  for (const b of content) {
    if (b && b.type === 'server_tool_use' && !ANTHROPIC_SERVER_TOOLS.has(b.name)) {
      b.type = 'tool_use'
      n++
    }
  }
  return n
}

/* ─────────────────────────────────────────────────────────────
   SECOND HEAL — interrupted-turn corruption (failure 2026-06-26):
   a `tool_result` block stranded inside an ASSISTANT message.

   When a turn is aborted/interrupted mid-tool-call, Claude Code can
   persist a single assistant message holding BOTH the tool_use AND its
   tool_result (plus stray thinking/text). Anthropic strictly 400s:
     messages.N: tool_result blocks can only be in user messages
   and the room wedges — every send re-hits message N and fails (exactly
   what bricked the /code GLM session, transcript line 1196 / messages.165).

   THE FIX: in an assistant content array, drop every stray tool_result
   AND the tool_use block(s) it pairs with (same id) — removing the pair
   together so no orphaned tool_use is left behind (an orphan would 400
   differently: "tool_use ids were found without tool_result blocks").
   The aborted call is dead history; dropping it lets the session resume.
   If the message would be left empty, leave a placeholder text block
   (Anthropic rejects a content-less assistant message). In-place, no row
   split — so Claude Code's own uuid/parentUuid chain stays intact.
   Returns the new content array + count removed. ───────────────────── */
function fixToolResultInAssistant(content) {
  if (!Array.isArray(content)) return { removed: 0, content }
  const resultIds = new Set()
  for (const b of content) if (b && b.type === 'tool_result') resultIds.add(b.tool_use_id)
  if (!resultIds.size) return { removed: 0, content } // no stray result here — nothing to do
  const before = content.length
  let next = content.filter((b) =>
    b && b.type !== 'tool_result' && !(b.type === 'tool_use' && resultIds.has(b.id)))
  if (next.length === 0) next = [{ type: 'text', text: '[interrupted turn removed by transcript-sanitize]' }]
  return { removed: before - next.length, content: next }
}

/* ─────────────────────────────────────────────────────────────
   THIRD HEAL — dangling tool_use (S4 clean-redispatch, 2026-06-30):
   a lane force-killed mid-tool-call leaves an assistant message with a
   tool_use block that has NO matching tool_result anywhere in the
   transcript. On the next SDK replay Anthropic 400s:
     "tool_use ids were found without tool_result blocks"
   and the lane cannot resume.

   THE FIX: cross-row scan — collect every tool_use id and every
   tool_result tool_use_id across the whole transcript; any tool_use id
   with no matching tool_result is "dangling". For each assistant message
   that holds dangling calls, inject a synthetic user message immediately
   after it carrying one tool_result per dangling id:
     { type:'tool_result', tool_use_id:<id>, content:'[interrupted]', is_error:true }
   This is the minimal valid placeholder that unblocks the next turn.

   Idempotent: a tool_use already paired with a tool_result is untouched.
   A second pass over the same (now-healed) transcript is a no-op because
   the synthetic results are part of the file and pair the calls.
   ───────────────────────────────────────────────────────────── */

// Return all tool_use ids from a parsed row (checks .message.content AND top-level .content).
function getToolUseIds(obj) {
  const ids = []
  const scan = (content) => {
    if (!Array.isArray(content)) return
    for (const b of content) { if (b && b.type === 'tool_use' && b.id) ids.push(b.id) }
  }
  if (obj.message) scan(obj.message.content)
  scan(obj.content)
  return ids
}

// Collect all tool_result tool_use_ids from a parsed row into a Set.
function collectToolResultIds(obj, into) {
  const scan = (content) => {
    if (!Array.isArray(content)) return
    for (const b of content) { if (b && b.type === 'tool_result' && b.tool_use_id) into.add(b.tool_use_id) }
  }
  if (obj.message) scan(obj.message.content)
  scan(obj.content)
}

// Return the role of a parsed row ('assistant' | 'user' | null).
function getRole(obj) {
  if (!obj) return null
  if (obj.message && obj.message.role) return obj.message.role
  if (obj.type === 'assistant') return 'assistant'
  if (obj.type === 'user') return 'user'
  return null
}

/**
 * Heal 3: scan parsed objects for dangling tool_use ids; insert synthetic
 * user rows immediately after the assistant rows that own them.
 * @param {string[]} rows  — string rows (already updated by Heals 1+2)
 * @param {(object|null)[]} parsed — objects (mutated in-place by Heals 1+2)
 * @returns {{ rows: string[], injected: number }}
 */
function fixDanglingToolUse(rows, parsed) {
  // Full-transcript scan: collect every tool_result tool_use_id (= paired ids).
  const pairedIds = new Set()
  for (const obj of parsed) {
    if (obj) collectToolResultIds(obj, pairedIds)
  }

  let injected = 0
  const out = []
  for (let i = 0; i < rows.length; i++) {
    out.push(rows[i])
    const obj = parsed[i]
    if (!obj || getRole(obj) !== 'assistant') continue

    const dangling = getToolUseIds(obj).filter(id => !pairedIds.has(id))
    if (!dangling.length) continue

    // Inject synthetic user row with one tool_result per dangling call.
    const synRow = {
      type: 'user',
      message: {
        role: 'user',
        content: dangling.map(id => ({
          type: 'tool_result',
          tool_use_id: id,
          content: '[interrupted]',
          is_error: true,
        })),
      },
    }
    out.push(JSON.stringify(synRow))
    // Mark injected ids as paired so a second pass treats them as clean (idempotency).
    for (const id of dangling) pairedIds.add(id)
    injected += dangling.length
  }

  return { rows: out, injected }
}

/**
 * Sanitize one transcript file in place. Returns { lines, blocks } counting the
 * transcript lines rewritten and the individual blocks healed/injected. A missing,
 * unreadable, or already-clean file is a silent no-op ({ lines: 0, blocks: 0 }).
 */
export function sanitizeTranscript(file) {
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return { lines: 0, blocks: 0 } // no transcript yet (fresh session) — nothing to do
  }
  const fileHasStu = raw.includes(STU_MARKER)
  const fileHasTr = raw.includes(TR_MARKER)
  const fileHasTu = raw.includes(TU_MARKER)
  if (!fileHasStu && !fileHasTr && !fileHasTu) return { lines: 0, blocks: 0 } // fast path: nothing illegal possible

  const rows = raw.split('\n')
  let lines = 0
  let blocks = 0

  // Pre-parse ALL rows so Heal 3 can do cross-row analysis.
  // Heals 1+2 mutate these objects in-place, so parsed[i] always reflects the
  // post-heal state when Heal 3 runs. Unparseable lines → null (left byte-identical).
  const parsed = rows.map(row => {
    if (!row) return null
    try { return JSON.parse(row) } catch { return null }
  })

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    if (!row) continue
    const rowHasStu = row.includes(STU_MARKER)
    const rowHasTr = row.includes(TR_MARKER)
    if (!rowHasStu && !rowHasTr) continue
    const obj = parsed[i]
    if (!obj) continue // unparseable — already null, leave byte-identical
    let n = 0
    // Pass 1 — foreign server_tool_use → tool_use (any message).
    if (rowHasStu) {
      if (obj.message && typeof obj.message === 'object') n += fixContent(obj.message.content)
      n += fixContent(obj.content)
    }
    // Pass 2 — stray tool_result inside an assistant message → drop it + its paired tool_use.
    if (rowHasTr) {
      if (obj.message && obj.message.role === 'assistant') {
        const r = fixToolResultInAssistant(obj.message.content)
        if (r.removed) { obj.message.content = r.content; n += r.removed }
      }
      if (obj.type === 'assistant' && Array.isArray(obj.content)) {
        const r = fixToolResultInAssistant(obj.content)
        if (r.removed) { obj.content = r.content; n += r.removed }
      }
    }
    if (n > 0) {
      rows[i] = JSON.stringify(obj)
      lines++
      blocks += n
    }
  }

  // Heal 3 — dangling tool_use: cross-row scan + synthetic row insertion.
  // Runs after Heals 1+2 so parsed objects already reflect those fixes.
  //
  // Gate: run whenever the fast-path was NOT taken — i.e., always here.
  // The old `if (fileHasTu)` guard was wrong for a heal that depends on Heal 1's
  // output: Heal 1 can create NEW tool_use blocks by flipping server_tool_use, but
  // the raw `"server_tool_use"` string does NOT contain the `"tool_use"` substring
  // (the `server_` prefix + underscore break the literal match), so fileHasTu=false
  // and Heal 3 was skipped — leaving the now-dangling call unhealed (bug C9).
  // The fast-path early-return above is the real no-op gate for truly-clean files.
  let outRows = rows
  {
    const h3 = fixDanglingToolUse(rows, parsed)
    if (h3.injected) {
      outRows = h3.rows
      blocks += h3.injected
    }
  }

  if (!blocks) return { lines: 0, blocks: 0 } // nothing was changed by any heal

  // Atomic write — a crash mid-write must never leave a truncated transcript.
  const tmp = `${file}.tp-sanitize.tmp`
  fs.writeFileSync(tmp, outRows.join('\n'))
  fs.renameSync(tmp, file)
  return { lines, blocks }
}

/**
 * Resolve cwd+sessionId to a path and sanitize. Wrapped so a sanitize failure
 * can never block session start — worst case the room behaves as it did before.
 * Returns the same shape as sanitizeTranscript.
 */
export function sanitizeSession(cwd, sessionId) {
  if (!sessionId) return { lines: 0, blocks: 0 }
  try {
    return sanitizeTranscript(transcriptPath(cwd, sessionId))
  } catch {
    return { lines: 0, blocks: 0 }
  }
}

/* ─────────────────────────────────────────────────────────────
   CLI — manual recovery for a wedged transcript (the auto-heal runs on
   every resume via claude-session.mjs; this is the break-glass tool):
     node bridge/transcript-sanitize.mjs <path-to-transcript.jsonl>
     node bridge/transcript-sanitize.mjs <cwd> <sessionId>
   Prints what it healed. A backup (<file>.bak) is written before any
   change so a bad heal is one `mv` from undone.
   ───────────────────────────────────────────────────────────── */
if (import.meta.url === `file://${process.argv[1]}`) {
  const a = process.argv.slice(2)
  if (a.length === 0) {
    process.stderr.write('usage: transcript-sanitize.mjs <transcript.jsonl> | <cwd> <sessionId>\n')
    process.exit(2)
  }
  const file = a.length >= 2 ? transcriptPath(a[0], a[1]) : a[0]
  if (!fs.existsSync(file)) { process.stderr.write(`not found: ${file}\n`); process.exit(1) }
  fs.copyFileSync(file, `${file}.bak`) // break-glass backup
  const r = sanitizeTranscript(file)
  process.stdout.write(r.blocks
    ? `healed ${r.blocks} malformed tool block(s) across ${r.lines} line(s) in ${file}\n  backup: ${file}.bak\n`
    : `no malformed tool blocks found in ${file} (already clean)\n`)
  process.exit(0)
}
