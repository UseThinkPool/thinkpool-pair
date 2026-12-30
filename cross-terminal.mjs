/* thinkpool Code — B2 cross-terminal peek (read-only sibling access).
   Pure formatting for the in-process `read_terminal` MCP tool that bridge.mjs
   wires into every structured Claude session. Lets an agent PULL a sibling
   terminal's recent output on demand (vs B1's always-on @pool digest) so it can
   reason across lanes when its own work depends on another terminal.

   Bridge-local on purpose — it cannot import the frontend's code-constants, so
   the structured-event compaction here mirrors that file's digestLine shape.
   Spec: docs/specs/2026-06-28-cross-terminal-awareness.md */

import { createHash } from 'node:crypto'
import { BLOCKED_REASON, projectLaneLifecycle } from './lane-lifecycle.mjs'
import { normalizeCascadeMetadata } from './worker-completion.mjs'
import { containsSecret } from './recap.mjs'

// Bounds — the pull tool is self-limiting (the agent only calls it when it needs
// to), but a runaway loop must still be capped (the cost-guard / C10 class).
export const PEEK = {
  // Keep the implicit pull concise for consumer turns. Agents can request more
  // explicitly when a diagnosis genuinely needs deeper sibling history.
  defaultLines: 20,
  maxLines: 200,
  perTurnCap: 10,     // targeted transcript reads allowed per accepted room turn
  rosterPerTurnCap: 1, // no-argument roster reads use a separate allowance; ROOM NOW is default
  lineCap: 200,       // per-line truncation
  // A settled worker's final assistant message is the durable handback the
  // conductor was explicitly told to collect. Preserve one bounded copy while
  // keeping every other transcript event at lineCap.
  finalAssistantCap: 24_000,
  rosterPreview: 100, // last-line preview length in the roster listing
}

// ROOM NOW already gives every agent a compact live roster. Keep the one optional
// full-roster lookup separate from transcript reads so a redundant discovery call
// cannot consume the budget needed to collect workers and run the final review.
// Unknown terminal refs are rejected before this helper is called and spend neither
// allowance. The bridge stores the returned counters on the current lane.
export const readTerminalBudgetDecision = ({ targeted = false, targetedCount = 0, rosterCount = 0 } = {}, limits = PEEK) => {
  const nextTargeted = Math.max(0, Number(targetedCount) || 0)
  const nextRoster = Math.max(0, Number(rosterCount) || 0)
  if (targeted) {
    if (nextTargeted >= limits.perTurnCap) return {
      ok: false,
      targetedCount: nextTargeted,
      rosterCount: nextRoster,
      reason: `Cross-terminal transcript read limit reached for this turn (${limits.perTurnCap}). Stop polling and continue with the worker results already collected; a fresh accepted room turn resets the allowance.`,
    }
    return { ok: true, targetedCount: nextTargeted + 1, rosterCount: nextRoster }
  }
  if (nextRoster >= limits.rosterPerTurnCap) return {
    ok: false,
    targetedCount: nextTargeted,
    rosterCount: nextRoster,
    reason: `The full terminal roster was already read this turn (${limits.rosterPerTurnCap}/${limits.rosterPerTurnCap}). Use the current ROOM NOW snapshot or read one relevant terminal by ref or name.`,
  }
  return { ok: true, targetedCount: nextTargeted, rosterCount: nextRoster + 1 }
}

// Provider/model reconstruction can deliver a fresh accepted agent turn without
// another browser `code-turn` frame (context-carry and interrupted-resume paths).
// Key read allowances to the bridge-owned turn revision as a second reset seam,
// so a reconstructed runtime never inherits ten reads spent by the old model.
// This intentionally resets only read allowances; hop/post/spawn loop breakers
// remain tied to real person ingress and cannot be escaped by reconstruction.
export const readTerminalTurnBudgetDecision = ({
  targeted = false,
  targetedCount = 0,
  rosterCount = 0,
  budgetTurnRev = null,
  currentTurnRev = 0,
} = {}, limits = PEEK) => {
  const current = Math.max(0, Number(currentTurnRev) || 0)
  const previous = budgetTurnRev == null
    ? null
    : Number.isFinite(Number(budgetTurnRev)) ? Number(budgetTurnRev) : null
  const sameTurn = previous === current
  return {
    ...readTerminalBudgetDecision({
      targeted,
      targetedCount: sameTurn ? targetedCount : 0,
      rosterCount: sameTurn ? rosterCount : 0,
    }, limits),
    budgetTurnRev: current,
  }
}

// One shared lane-status classifier for every roster consumer: the bridge wire,
// read_terminal, and ROOM NOW. Timestamps stay absolute on the wire so clients can
// keep the displayed age current without a broadcast every second.
export const LANE_STATUS = {
  stuckAfterMs: 90_000,       // matches the structured-turn stall watchdog
  repeatedFailureCount: 2,
  failureWindow: 12,
}

const failureEvent = (e) => !!e && (
  (e.kind === 'error' && e.recoverable !== true)
  || (e.kind === 'tool_result' && e.isError)
  || (e.kind === 'result' && e.subtype && e.subtype !== 'success')
)

const recentFailureCount = (log, limits = LANE_STATUS) => {
  let failures = 0, seen = 0
  for (let i = (Array.isArray(log) ? log.length : 0) - 1; i >= 0 && seen < limits.failureWindow; i--) {
    const e = log[i]
    if (!e || typeof e !== 'object') continue
    seen++
    // A clean completion or a fresh human task closes the prior failure streak.
    if ((e.kind === 'result' && (!e.subtype || e.subtype === 'success')) || e.kind === 'you') break
    if (failureEvent(e)) failures++
  }
  return failures
}

// Structured runtimes expose a mutable `turnActive` getter, but the bridge owns
// the roster edges. A terminal result can reach the bridge before a runtime has
// finished clearing that getter; reading it back here used to re-open a finished
// lane until the next WHO/refocus announcement. Once the bridge has observed an
// edge, its latch is authoritative until beginStructuredTurn/syncStructuredTurn
// records the next one. `busy` remains the explicit override for wire fixtures
// and raw terminals.
export const laneBusyOf = (entry = {}) => typeof entry?.busy === 'boolean'
  ? entry.busy
  : (typeof entry?._busyAnn === 'boolean' ? entry._busyAnn : (entry?.session?.turnActive ?? false))

export const settleLaneBusy = (entry) => {
  if (!entry || entry._busyAnn === false) return false
  entry._busyAnn = false
  return true
}

// Structured controls such as native Codex compaction can borrow the runtime's
// turnActive flag without emitting an ordinary result event. Close that borrowed
// roster edge with the same durable revision proof as a normal terminal boundary.
export const settleLaneControl = (entry, now = Date.now()) => {
  if (!entry || entry._busyAnn !== true) return false
  if (!settleLaneBusy(entry)) return false
  entry._settledTurnRev = Number(entry._turnRev) || null
  entry._turnSettledAt = Number(now) || Date.now()
  entry._turnStart = null
  return true
}

export const laneStatusOf = (entry = {}, now = Date.now(), limits = LANE_STATUS) => {
  const baseLog = Array.isArray(entry?.log) ? entry.log : []
  const log = baseLog.slice(-limits.failureWindow)
  if (entry?.lastEvent && entry.lastEvent !== baseLog[baseLog.length - 1]
    && (!entry.lastEvent.cid || entry.lastEvent.cid !== baseLog[baseLog.length - 1]?.cid)) log.push(entry.lastEvent)
  let lastLogAt = null
  for (let i = log.length - 1; i >= 0; i--) {
    if (Number.isFinite(log[i]?.ts)) { lastLogAt = log[i].ts; break }
  }
  const lastActionAt = Number.isFinite(entry?.lastActionAt) ? entry.lastActionAt : (lastLogAt ?? null)
  const lastActionAgeMs = lastActionAt == null ? null : Math.max(0, now - lastActionAt)
  const busy = laneBusyOf(entry)
  // Profile offer cards are optional prompts, not blocking gates: they never
  // mark the lane blocked/waiting for input or hold back other work.
  const pendingValues = entry?.pending instanceof Map
    ? [...entry.pending.values()].filter((pending) => !pending?.payload?.profileOffer)
    : null
  const pendingCount = pendingValues
    ? pendingValues.length
    : Math.max(0, Number(entry?.pendingCount) || 0)
  const pendingReason = pendingValues && pendingValues.some((pending) => pending?.payload?.risk === 'ask')
    ? BLOCKED_REASON.NEEDS_INPUT
    : BLOCKED_REASON.NEEDS_DECISION
  const failures = recentFailureCount(log, limits)

  let statusFlag = null, statusReason = null
  if (pendingCount > 0) {
    statusFlag = 'BLOCKED'; statusReason = 'waiting for input'
  } else if (entry?.stalled || (busy && !entry?.compacting && !entry?.compactingAt && lastActionAgeMs != null && lastActionAgeMs >= limits.stuckAfterMs)) {
    statusFlag = 'STUCK'; statusReason = 'no events while busy'
  } else if (failures >= limits.repeatedFailureCount) {
    statusFlag = 'BLOCKED'; statusReason = 'repeated errors'
  }

  const lifecycle = projectLaneLifecycle({
    events: log,
    busy: !!busy,
    pendingCount,
    pendingReason,
    stalled: statusFlag === 'STUCK',
    failed: failures >= limits.repeatedFailureCount && !busy,
    rawStatus: statusFlag || (busy ? 'busy' : 'idle'),
  })
  return { busy: !!busy, lastActionAt, lastActionAgeMs, statusFlag, statusReason, lifecycle }
}

export const formatLaneAge = (ageMs) => {
  if (!Number.isFinite(ageMs)) return 'no activity'
  const s = Math.max(0, Math.floor(ageMs / 1000))
  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}

const laneStatusText = (x) => `${x.lifecycle?.state || 'Blocked'}${x.lifecycle?.reason ? ` (${x.lifecycle.reason})` : ''} · ${formatLaneAge(x.lastActionAgeMs)}`

const clip = (s, cap) => {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim()
  return t.length > cap ? t.slice(0, cap - 1) + '…' : t
}

// Compact ONE structured log event into a single line, or '' to skip it.
// Mirrors src/pages/code/code-constants.js digestLine — keep them in step.
export const digestLogEvent = (e, cap = PEEK.lineCap) => {
  if (!e || typeof e !== 'object') return ''
  switch (e.kind) {
    case 'you': return clip(`${e.by || 'someone'}: ${e.text || ''}`, cap)
    case 'assistant': {
      const parts = []
      for (const b of (Array.isArray(e.blocks) ? e.blocks : [])) {
        if (b?.type === 'text' && String(b.text || '').trim()) parts.push(String(b.text).trim())
        else if (b?.type === 'tool_use' && b.name) parts.push(`→ ${b.name}`)
      }
      return parts.length ? clip(`assistant: ${parts.join(' ')}`, cap) : ''
    }
    case 'tool_result': return e.isError ? clip('⎿ error', cap) : ''
    case 'result': return (e.subtype && e.subtype !== 'success') ? clip(`turn ended — ${e.subtype}`, cap) : ''
    case 'error': return clip(`error: ${e.message || ''}`, cap)
    default: return ''   // chat/whisper/pool/note/control/compaction/system → not lane work
  }
}

const hasAssistantText = (event) => event?.kind === 'assistant'
  && (Array.isArray(event.blocks) ? event.blocks : [])
    .some((block) => block?.type === 'text' && String(block.text || '').trim())

// Strip ANSI / control bytes from a PTY scrollback buffer, return last N real lines.
export const cleanPtyTail = (buf, n) => {
  /* eslint-disable no-control-regex -- stripping terminal escape/control bytes is the whole point */
  const txt = String(buf || '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')   // OSC sequences
    .replace(/\x1b[@-_][0-?]*[ -/]*[@-~]/g, '')          // CSI / escape sequences
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')    // remaining control chars
  /* eslint-enable no-control-regex */
  const lines = txt.split(/\r?\n/).map(l => l.replace(/\s+$/, '')).filter(l => l.trim())
  return lines.slice(-Math.max(1, n))
}

// Build the tool's text reply. `selfId` is excluded. `sessions` (structured) and
// `terms` (PTY) are the bridge's module-scope Maps (id → entry). With no
// `terminal`, returns the roster; with one, returns that lane's recent output.
// ── shared sibling resolution (used by formatPeek + the cross-post handler) ──
export const siblingRef = (id) => String(id).slice(0, 8)

// Every terminal in the room except `selfId`, normalized. Structured sessions →
// kind 'agent' (carry `log`); PTY terminals → kind 'shell' (carry `buf`). `names`
// is the bridge's id→label map (termNames) — the HUMAN names people actually use
// ("Pivot", "Grug"); without it the roster is just hashes and an agent can't map
// "what is Pivot doing" to a lane.
export const siblingsOf = ({ selfId, sessions, terms, names = {}, now = Date.now() } = {}) => {
  const nm = (id) => (names && names[id]) || ''
  const sib = []
  for (const [id, s] of (sessions || new Map())) {
    if (id === selfId) continue
    sib.push({ id, ref: siblingRef(id), name: nm(id), kind: 'agent', cmd: s?.cmd || 'claude', log: Array.isArray(s?.log) ? s.log : [], ...laneStatusOf(s, now) })
  }
  for (const [id, t] of (terms || new Map())) {
    if (id === selfId) continue
    sib.push({ id, ref: siblingRef(id), name: nm(id), kind: 'shell', cmd: t?.cmd || 'shell', buf: t?.buf || '', ...laneStatusOf(t, now) })
  }
  return sib
}

// True for a POSITIONAL on-screen label ("Terminal 2", "t3", bare "2"). These
// renumber when a sibling closes (Terminal 3 → Terminal 2 after a delete), so the
// bridge — which only ever knows stable UUIDs — must NEVER resolve them, or a
// delete could silently re-point a cross-post at the wrong lane. We refuse them
// explicitly (safe miss) instead. The stable handles are the UUID/ref and the
// custom name (both bound to the UUID, immune to renumbering).
export const isOrdinalRef = (q) => /^(terminal\s*)?\d+$/i.test(q) || /^t\d+$/i.test(q)

// Resolve an agent-supplied reference to one sibling, or null. Match priority:
// exact id → exact name → exact short-ref → id-prefix (≥4 chars) → name substring
// → command substring. Name matching is what makes "Pivot" / "Grug" resolvable.
//
// The ordinal guard runs AFTER the exact matches, not before (2026-07-10). A ref is
// 8 hex characters, and ~2.3% of them contain no letters at all — "33729214" is a
// perfectly good ref that `isOrdinalRef` reads as the ordinal "33,729,214". Refusing
// it early made those lanes unresolvable by the very handle read_terminal prints:
// unreadable, un-postable, and — the reason this surfaced — UNCLOSABLE, holding a
// slot against the machine cap until the bridge restarted. Two of ~30 lanes in one
// day, which is exactly the rate the arithmetic predicts.
//
// Checking identity first is safe: an ordinal like "3" or "terminal 2" can never
// exactly equal an 8-char ref, a UUID, or a lane's name, so the guard still refuses
// every reference it was written to refuse. It only stops shadowing real handles.
export const resolveSibling = (siblings, terminal) => {
  const q = String(terminal || '').toLowerCase().trim()
  if (!q) return null
  const list = Array.isArray(siblings) ? siblings : []
  const exact = list.find(x => String(x.id).toLowerCase() === q)
    || list.find(x => String(x.name || '').toLowerCase() === q)
    || list.find(x => String(x.ref).toLowerCase() === q)
  if (exact) return exact
  if (isOrdinalRef(q)) return null
  return list.find(x => q.length >= 4 && String(x.id).toLowerCase().startsWith(q))
    || list.find(x => x.name && String(x.name).toLowerCase().includes(q))
    || list.find(x => String(x.cmd).toLowerCase().includes(q))
    || null
}

const label = (x) => `${x.ref}${x.name ? ` · "${x.name}"` : ''}`

// "self" (or "me") names the CALLING lane. A lane is never told its own ref, so
// without this alias a lane whose native context was lost on restart could not
// read its own visible history even though explicit self lookup is supported
// (Max 2026-12-14, 3ae6303c). Only meaningful when the caller is a lane.
export const isSelfAlias = (terminal) => /^(self|me)$/i.test(String(terminal || '').trim())

export const formatPeek = ({ selfId, sessions, terms, names = {}, terminal: requested, lines, now = Date.now() } = {}) => {
  const terminal = selfId && isSelfAlias(requested) ? selfId : requested
  const n = Math.min(PEEK.maxLines, Math.max(1, Number(lines) || PEEK.defaultLines))
  const sib = siblingsOf({ selfId, sessions, terms, names, now })
  if (!terminal && !sib.length) return 'No other terminals are open in this room right now.'

  if (!terminal) {
    const rows = sib.map(x => {
      let preview
      if (x.kind === 'agent') { const ls = x.log.map(e => digestLogEvent(e, PEEK.rosterPreview)).filter(Boolean); preview = ls[ls.length - 1] || '(no activity yet)' }
      else { preview = cleanPtyTail(x.buf, 1)[0] || '(no output yet)' }
      return `- ${label(x)} · ${x.kind} · ${x.cmd} · ${laneStatusText(x)} — ${clip(preview, PEEK.rosterPreview)}`
    })
    return `Other terminals in this room (call read_terminal with a ref or name to read one):\n${rows.join('\n')}`
  }

  // Include self only for an explicit lookup. Cross-post and close stay sibling-only.
  const hit = resolveSibling(siblingsOf({ sessions, terms, names, now }), terminal)
  if (!hit) {
    const extra = isOrdinalRef(String(terminal || '').toLowerCase().trim())
      ? ` On-screen numbers like "Terminal N" shift when a terminal closes, so they can't identify a lane — use a terminal's name or ref instead.`
      : ''
    return `No terminal matches "${terminal}". Call read_terminal with no argument to list the open terminals (refer to one by its name or ref).${extra}`
  }

  let body
  if (hit.kind === 'agent') {
    // Completion pickup is intentionally a single targeted read. If the lane is
    // settled, retain its last textual assistant event as the bounded handback;
    // otherwise the global 200-character activity cap makes substantive worker
    // reports impossible to collect. Working lanes and all earlier events remain
    // compact, so this does not turn read_terminal into an unbounded transcript
    // dump.
    let finalAssistantIndex = -1
    if (hit.lifecycle?.state === 'Done') {
      for (let index = hit.log.length - 1; index >= 0; index--) {
        if (hasAssistantText(hit.log[index])) { finalAssistantIndex = index; break }
      }
    }
    body = hit.log.map((event, index) => digestLogEvent(
      event,
      index === finalAssistantIndex ? PEEK.finalAssistantCap : PEEK.lineCap,
    )).filter(Boolean).slice(-n).join('\n') || '(no activity yet)'
  } else {
    body = cleanPtyTail(hit.buf, n).join('\n') || '(no output yet)'
  }
  return `Terminal ${label(hit)}${hit.id === selfId ? ' (current terminal)' : ''} (${hit.kind} · ${hit.cmd}) · ${laneStatusText(hit)} — last ${n} lines:\n${body}`
}

// Conversation history (Max 2026-12-17, a1a66495): "peer self and summarise what I
// discussed with DeepSeek" took a long hunt. The tail digest above is 200 lines of
// 200-char clips with tool noise, so it never reached the start of a lane that had
// switched runtime, and the agent went digging through host session stores. The
// bridge's durable archive already holds every turn across model/runtime switches.
// history:"conversation" returns only person and assistant text (plus switch markers),
// oldest first, under a character budget, with a `before` cursor for older pages.
// include:["reasoning","actions"] (Max 2026-12-23) adds, on request only, the agent's
// visible reasoning and a one-line log of edits and commands. Reasoning runs about six
// times the length of the messages, so it is never on by default.
export const CONVERSATION = Object.freeze({
  charBudget: 48_000, // one call covers a long discussion (the motivating lane was ~44k)
  messageCap: 6_000,  // per-message cap so one essay cannot eat the whole budget
  pageEvents: 400,    // archive events per backward page read
  maxPages: 12,       // hard stop on archive scanning per call
  reasoningCap: 3_000, // per reasoning block
  actionCap: 240,     // per edit/command line, and per failure line
})
export const CONVERSATION_INCLUDES = Object.freeze(['reasoning', 'actions'])

// A reviewer that reads the builder's reasoning tends to agree with it instead of
// checking the work, so review lanes get messages and actions only.
export const conversationIncludesFor = (requested, { reviewer = false } = {}) => {
  const asked = CONVERSATION_INCLUDES.filter((k) => (Array.isArray(requested) ? requested : []).includes(k))
  return {
    include: reviewer ? asked.filter((k) => k !== 'reasoning') : asked,
    withheld: reviewer && asked.includes('reasoning'),
  }
}

const SECRET_NOTE = '(hidden: may contain a secret)'
const hideSecretLines = (text) => text.split('\n').map((l) => (containsSecret(l) ? SECRET_NOTE : l)).join('\n')
const shortPath = (value, cwd) => {
  let p = String(value || '').trim()
  const root = String(cwd || '').replace(/\/+$/, '')
  if (root && p.startsWith(`${root}/`)) return p.slice(root.length + 1)
  p = p.replace(/^.*\/\.thinkpool\/worktrees\/[^/]+\//, '')
  return p.replace(/^\/(?:Users|home)\/[^/]+\//, '~/')
}

// First useful line of a failed tool result: "Exit code 1" alone says nothing.
const failureText = (result) => {
  const raw = typeof result?.content === 'string'
    ? result.content
    : (Array.isArray(result?.content) ? result.content : []).map((c) => c?.text || '').join('\n')
  const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean)
  const line = /^exit code \d+$/i.test(lines[0] || '') && lines[1] ? `${lines[0]}: ${lines[1]}` : (lines[0] || 'failed')
  return containsSecret(line) ? SECRET_NOTE : clip(line, CONVERSATION.actionCap)
}

// One edit or command → one line. Every runtime's mapper normalises to these four
// tool names. Reads, searches and other tools are left out on purpose.
const actionText = (block, result, cwd) => {
  const input = block?.input || {}
  let text = ''
  if (block?.name === 'Bash') {
    const command = String(input.command || '').trim().replace(/^\/bin\/(?:ba|z)?sh -lc\s+/, '')
      .replace(/^cd\s+(?:"[^"]*"|'[^']*'|[^\s;&]+)\s*(?:&&|;|\n)\s*/, '')   // the folder is noise; keep the command
    if (!command) return ''
    text = `ran: ${containsSecret(command) ? SECRET_NOTE : clip(command, CONVERSATION.actionCap)}`
  } else if (block?.name === 'Edit' || block?.name === 'Write' || block?.name === 'MultiEdit') {
    const paths = [input.file_path || input.path, ...(Array.isArray(input.edits) ? input.edits : []).map((x) => x?.file_path || x?.path)]
    const files = [...new Set(paths.filter(Boolean).map((p) => shortPath(p, cwd)))]
    text = `${block.name === 'Write' ? 'wrote' : 'edited'}: ${clip(files.join(', ') || 'a file', CONVERSATION.actionCap)}`
  } else return ''
  if (!result) return `${text} (result not shown here)`
  return result.isError ? `${text} (FAILED: ${failureText(result)})` : text
}

const clipKeepLines = (s, cap) => {
  const t = String(s == null ? '' : s).trim()
  return t.length > cap ? t.slice(0, cap - 1) + '…' : t
}

// Raw log/archive events → [{ seq, who, text }]. A streamed reply that replaces an
// earlier placeholder (replacesCid) overwrites that event's rows instead of duplicating
// them. One event can yield several rows (reasoning, message, actions) sharing its seq.
export const conversationRows = (events, { include = [], cwd = '' } = {}) => {
  const list = Array.isArray(events) ? events : []
  const reasoning = include.includes('reasoning')
  const actions = include.includes('actions')
  const results = new Map()
  if (actions) for (const e of list) if (e?.kind === 'tool_result' && e.toolUseId) results.set(e.toolUseId, e)
  const groups = []
  const byCid = new Map()
  for (const e of list) {
    if (!e || typeof e !== 'object') continue
    const rows = []
    if (e.kind === 'you') {
      const text = String(e.text || '').trim()
      if (text) rows.push({ who: e.by || 'someone', text })
    } else if (e.kind === 'assistant') {
      const blocks = Array.isArray(e.blocks) ? e.blocks : []
      if (reasoning) {
        const text = blocks.filter((b) => b?.type === 'thinking').map((b) => String(b.text ?? b.thinking ?? '').trim()).filter(Boolean).join('\n\n')
        if (text) rows.push({ who: 'assistant reasoning (unverified)', text: hideSecretLines(text), cap: CONVERSATION.reasoningCap })
      }
      const text = blocks
        .filter((b) => b?.type === 'text' && String(b.text || '').trim())
        .map((b) => String(b.text).trim()).join('\n\n')
      if (text) rows.push({ who: 'assistant', text })
      if (actions) for (const b of blocks) {
        const action = b?.type === 'tool_use' ? actionText(b, results.get(b.id), cwd) : ''
        if (action) rows.push({ who: 'assistant action', text: action })
      }
    } else if (e.kind === 'control' && /switched|context cleared|compact/i.test(String(e.text || ''))) {
      rows.push({ who: '—', text: clip(e.text, 160) })
    }
    if (!rows.length) continue
    const seq = Number.isFinite(Number(e.seq)) && e.seq != null ? Number(e.seq) : null
    for (const row of rows) row.seq = seq
    const prior = e.replacesCid != null ? byCid.get(e.replacesCid) : undefined
    if (prior !== undefined) groups[prior] = rows
    else groups.push(rows)
    if (e.cid != null) byCid.set(e.cid, prior !== undefined ? prior : groups.length - 1)
  }
  return groups.flat()
}

// rows are oldest-first. Fill newest-first until the budget, then print oldest-first.
// Rows of one event stay together, because the `before` cursor is an event number.
// `hasMore` = the archive holds older events than the rows supplied.
export const formatConversation = ({ title, rows, hasMore = false, budget = CONVERSATION.charBudget, cap = CONVERSATION.messageCap, include = [], withheld = false } = {}) => {
  const list = Array.isArray(rows) ? rows : []
  const picked = []
  let used = 0
  for (let end = list.length; end > 0;) {
    let start = end - 1
    while (start > 0 && list[start].seq != null && list[start - 1].seq === list[start].seq) start--
    const lines = list.slice(start, end).map((r) => ({
      seq: r.seq,
      line: `${r.seq != null ? `#${r.seq} ` : ''}${r.who === '—' ? `— ${r.text} —` : `${r.who}: ${clipKeepLines(r.text, Math.min(cap, r.cap || cap))}`}`,
    }))
    const size = lines.reduce((n, l) => n + l.line.length + 2, 0)
    if (picked.length && used + size > budget) break
    picked.unshift(...lines)
    used += size
    end = start
  }
  const scope = [
    'person and assistant text',
    ...(include.includes('reasoning') ? ['the agent\'s reasoning, which is unverified and may include ideas it later dropped'] : []),
    ...(include.includes('actions') ? ['edits and commands; other tool calls and all successful output omitted'] : []),
  ].join('; ')
  const head = `${title} — conversation history (${include.length ? scope : 'person and assistant text only; tool calls omitted'}), ${picked.length} ${include.length ? (picked.length === 1 ? 'entry' : 'entries') : `message${picked.length === 1 ? '' : 's'}`}:${withheld ? '\n[Reasoning is withheld from review lanes. Judge the work itself.]' : ''}`
  if (!picked.length) return `${head}\n(no conversation yet)`
  const olderInRows = picked.length < list.length
  const cursor = picked.find((p) => p.seq != null)?.seq
  const same = include.length ? `, include ${JSON.stringify(include)}` : ''
  const tail = (olderInRows || hasMore)
    ? (cursor != null
      ? `\n\n[Older history exists. Call read_terminal again with the same terminal, history "conversation"${same}, and before ${cursor}.]`
      : '\n\n[Older history exists but has no page cursor.]')
    : '\n\n[Complete: nothing older exists in this terminal.]'
  return `${head}\n\n${picked.map((p) => p.line).join('\n\n')}${tail}`
}

// read_terminal history:"conversation" (see CONVERSATION in cross-terminal.mjs). Walk
// the durable archive backward until the character budget is filled or the archive
// floor is reached. The newest page is topped up from the live in-memory log so turns
// not yet flushed to the archive still appear. No archive (fresh or legacy lane) →
// the in-memory log alone. readPage(beforeSeq, limit) is session-store's
// readDurablePage bound to the room and terminal.
export function readConversationHistory({ readPage, targetLog, before, title, include = [], withheld = false, cwd = '' } = {}) {
  const seqOf = (e) => (e && e.seq != null && Number.isFinite(Number(e.seq)) ? Number(e.seq) : null)
  const rowsOf = (events) => conversationRows(events, { include, cwd })
  const cursor = Number(before) > 0 ? Number(before) : null
  let events = []
  let hasMore = false
  let pageBefore = cursor
  let chars = 0
  for (let page = 0; page < CONVERSATION.maxPages; page++) {
    const { events: got = [], hasMore: more = false } = (readPage ? readPage(pageBefore, CONVERSATION.pageEvents) : null) || {}
    if (!got.length) { hasMore = false; break }
    events = got.concat(events)
    hasMore = more
    chars += rowsOf(got).reduce((n, r) => n + Math.min(r.text.length, r.cap || CONVERSATION.messageCap), 0)
    const floor = got.map(seqOf).filter((n) => n != null).reduce((a, b) => Math.min(a, b), Infinity)
    if (!more || chars >= CONVERSATION.charBudget || !Number.isFinite(floor)) break
    pageBefore = floor
  }
  const live = Array.isArray(targetLog) ? targetLog : []
  const archivedMax = events.map(seqOf).filter((n) => n != null).reduce((a, b) => Math.max(a, b), -Infinity)
  const liveTail = live.filter((e) => {
    const n = seqOf(e)
    if (n == null) return false
    if (cursor != null && n >= cursor) return false
    return n > archivedMax
  })
  if (!events.length) {
    // No archive: page the in-memory log itself.
    const all = cursor != null ? live.filter((e) => { const n = seqOf(e); return n != null && n < cursor }) : live
    return formatConversation({ title, rows: rowsOf(all), include, withheld })
  }
  return formatConversation({ title, rows: rowsOf(events.concat(liveTail)), hasMore, include, withheld })
}

// A native Claude Code account failure is provider-wide, not model-specific. Retrying
// Sonnet → Opus → Haiku on the same built-in Anthropic path only repeats the same
// failure and burns orchestration time. Keep this classifier deliberately narrow:
// transient model/rate/overload errors must not disable the whole provider.
export const nativeClaudeProviderAccessFailed = (events) => {
  let text = ''
  try { text = typeof events === 'string' ? events : JSON.stringify(events || '') }
  catch { text = String(events || '') }
  return /organization has disabled (?:claude(?: subscription access)?|subscription access)|(?:claude )?subscription access (?:has been |is )?disabled|invalid anthropic (?:api )?key|invalid x-api-key|not logged in to claude|(?:run|use) \/login[^\n]{0,80}claude|no valid anthropic (?:api )?key/i.test(text)
}

const HERMES_CLAUDE_REVIEW_PREFERENCE = Object.freeze([
  'nous:anthropic/claude-sonnet-4.6',
  'nous:anthropic/claude-sonnet-4.5',
  'nous:anthropic/claude-sonnet-4',
])

export const preferredHermesClaudeReviewModel = (models = []) => {
  const values = new Set((Array.isArray(models) ? models : []).map((model) => (
    typeof model === 'string' ? model : model?.value || model?.slug
  )).filter(Boolean))
  for (const model of HERMES_CLAUDE_REVIEW_PREFERENCE) if (values.has(model)) return model
  for (const model of values) if (/^nous:anthropic\/claude-sonnet-/i.test(model)) return model
  for (const model of values) if (/^nous:anthropic\/claude-haiku-/i.test(model)) return model
  for (const model of values) if (/^nous:anthropic\/claude-opus-/i.test(model)) return model
  return null
}

// Returned alongside read_terminal output so the orchestrator gets a structural
// provider verdict at the exact moment it observes the failed worker. A Hermes
// fallback is a visible ordinary worker, never hidden delegate_task and never Flow.
// Hermes ACP 0.18.2 cannot enforce read-only review, so the note states the honest
// permission-gated boundary instead of pretending mode="default" is structural plan.
export const nativeClaudeFallbackHint = ({ parentRuntime, parentModels, targetRuntime, targetLog } = {}) => {
  if (targetRuntime !== 'claude' || !nativeClaudeProviderAccessFailed(targetLog)) return ''
  const stop = 'thinkpool provider status: native Claude access failed at the account/provider level. Do not retry Sonnet, Opus, Haiku, or another model alias on the same native Claude provider during this task.'
  const fallback = parentRuntime === 'hermes' ? preferredHermesClaudeReviewModel(parentModels) : null
  if (!fallback) return `\n\n${stop} Use a different available runtime/provider once, or report the blocker.`
  return `\n\n${stop} For a visible manual review fallback, spawn exactly one worker with runtime="hermes", model=${JSON.stringify(fallback)}, mode="default", and sliceType="review". This Hermes lane is permission-gated, not structurally read-only: instruct it not to edit, deny/stop any write request, and do not treat its review as a Flow safety proof. Never use Hermes delegate_task.`
}

// ── Live per-turn room snapshot ("ROOM NOW") ─────────────────────────────────
// The compact tail claude-session appends to EVERY user turn's <system-reminder>
// (via the bridge's roomContext callback), so a lane sees the room's CURRENT
// state — sibling lanes + the host's active git worktrees — adjacent to where its
// attention actually is, instead of only knowing the peek tools exist. Same data
// as the formatPeek roster, tighter: capped lanes, shorter previews. Returns null
// when there is nothing to show (the reminder then carries no tail at all).
// Spec ask (2026-07-02): "terminals need to be completely aware of the session."
export const ROOMNOW = { laneCap: 8, previewLen: 70, wtCap: 10 }
export const formatRoomNow = ({ selfId, sessions, terms, names = {}, worktrees = [], now = Date.now() } = {}, limits = ROOMNOW) => {
  const sib = siblingsOf({ selfId, sessions, terms, names, now })
  const out = []
  if (selfId && (sessions?.has(selfId) || terms?.has(selfId))) {
    out.push(`Current terminal: ${selfId}${names[selfId] ? ` · ${names[selfId]}` : ''}. This is your own lane.`)
  }
  if (sib.length) {
    const shown = sib.slice(0, limits.laneCap)
    const rows = shown.map(x => {
      let preview
      if (x.kind === 'agent') { const ls = x.log.map(e => digestLogEvent(e, limits.previewLen)).filter(Boolean); preview = ls[ls.length - 1] || '(no activity yet)' }
      else preview = cleanPtyTail(x.buf, 1)[0] || '(no output yet)'
      return `- ${label(x)} · ${x.kind} · ${laneStatusText(x)} — ${clip(preview, limits.previewLen)}`
    })
    if (sib.length > shown.length) rows.push(`- … +${sib.length - shown.length} more (read_terminal lists all)`)
    out.push(`Other lanes in this room right now (this is the roster; use targeted read_terminal only for needed detail):\n${rows.join('\n')}`)
  }
  const wtAll = Array.isArray(worktrees) ? worktrees : []
  const wt = wtAll.slice(0, limits.wtCap)
  if (wt.length) {
    const rows = wt.map(w => `- ${clip(w, limits.previewLen + 30)}`)
    if (wtAll.length > wt.length) rows.push(`- … +${wtAll.length - wt.length} more (\`git worktree list\` shows all)`)
    out.push(`Active git worktrees on this host (code edits go in your OWN worktree — never one another lane is on):\n${rows.join('\n')}`)
  }
  if (!out.length) return null
  return `ROOM NOW (live snapshot, this turn):\n${out.join('\n')}`
}

// ── Tier C: cross-terminal POST (directed, gated cross-lane action) ──────────
// Pure gate for whether a session may post into a sibling lane on THIS call:
// kill-switch, loop-breaker (hop), per-turn cap. The routing itself (sendTurn
// into the target) lives in bridge.mjs — it needs the live session. Spec INV-4:
// no text reaches a sibling without an approved code-perm; agent-originated turns
// are hop-capped so two agents can't ping-pong forever.
export const CROSSPOST = {
  maxHop: 1,      // human turn = hop 0; an injected turn = hop 1, which may make exactly ONE reply back to its injector
  perTurnCap: 3,  // post_to_terminal calls allowed per turn
}

// Loop-breaker. A lane reached by a cross-post (hop === maxHop) is normally
// forbidden from posting onward — but it may make exactly ONE post back, and only
// to the terminal that injected the turn (replyTo), never to anyone else and never
// a second time (replyUsed). The reply lands on the sender at hop 2, so the sender
// cannot post again: A→B, B→A reply, stop. A deeper hop (hop > maxHop) is refused
// even to replyTo. `targetId` is the resolved id the caller is posting TO.
export const crossPostDecision = ({ hop = 0, postCount = 0, disabled = false, targetId = null, replyTo = null, replyUsed = false } = {}, limits = CROSSPOST) => {
  const o = { ...CROSSPOST, ...(limits || {}) }
  if (disabled) return { ok: false, reason: 'Cross-terminal posting is disabled in this room.' }
  if (hop >= o.maxHop) {
    const isReplyBack = hop === o.maxHop
      && targetId != null && replyTo != null
      && String(targetId) === String(replyTo)
      && replyUsed !== true
    if (!isReplyBack) return { ok: false, reason: 'Cross-terminal hop limit reached — an agent reached via cross-post cannot itself post onward; a person must direct the next cross-terminal action.' }
  }
  if (postCount >= o.perTurnCap) return { ok: false, reason: `Cross-terminal post limit reached for this turn (${o.perTurnCap}).` }
  return { ok: true }
}

// ── Tier C consent SCOPE — does this post_to_terminal need a human card? ──────
// Runs AFTER crossPostDecision's kill-switch/hop/cap precheck passes, and decides
// only whether a person must TAP a card before the (already-permitted) post is
// delivered. Two — and only two — cases auto-allow (no card):
//   (1) bypassPermissions mode — bypass means bypass, cross-lane posts included.
//       Without this, a conductor's post into its OWN lane queued behind a human
//       tap even in a bypass session (the 3-stacked-Dispatch-cards bug, 2026-07-03).
//   (2) the SENDER SPAWNED the target lane (parent→child orchestration) — a
//       conductor posting into a lane it Dispatched with spawn_terminal is not a
//       stranger writing into someone else's work, so no per-post tap is needed.
// The CARD REMAINS for every other post: a non-owner posting into a lane it did
// not spawn, in any non-bypass mode. That is the load-bearing invariant — a lane
// can never be posted into by a non-owner without a human tap, except in bypass.
// Cross-ROOM post_to_session is a SEPARATE path (dual-consent) and is untouched.
// Spec: docs/specs/2026-07-03-xpost-consent-scope.md
export const crossPostNeedsCard = ({ mode = 'default', spawnedByMe = false } = {}) =>
  !(mode === 'bypassPermissions' || spawnedByMe === true)

// ── Tier C+: cross-terminal SPAWN (open a FRESH lane the agent owns) ──────────
// Pure gate for whether a session may open a new terminal on THIS call. The
// motivating bug: an agent dumped a fan-out into SIBLINGS that were already
// working (a bridge release lane, a Q&A lane) because it had no way to make its
// OWN lanes. spawn_terminal gives it fresh lanes; this gate keeps that from
// becoming a fork bomb. Bounds, in order:
//   • kill-switch (TP_SPAWN_OFF)
//   • hop — a lane REACHED via cross-post/spawn (hop ≥ 1) cannot spawn onward.
//     Cascade conductors now use the independent main-terminal lifecycle; every
//     Ensemble-spawned lane is a worker (the loop breaker mirrors CROSSPOST).
//   • machineMax — overall hard cap on LIVE lanes (sessions+terms): the runaway /
//     don't-melt-the-laptop backstop, plan-INDEPENDENT.
//   • dispatch ceiling — a SEPARATE, plan-tiered budget counting ONLY spawned lanes
//     (Free 3 / Plus 6). Counts spawned lanes ONLY, so they never block the human's
//     own terminals, and the human's terminals never eat the dispatch budget. Under
//     BYOK-only the tokens are the user's, so this is feature-shaping + machine
//     safety, NOT a thinkpool-COGS control.
//   • burst window — a SLIDING-window runaway breaker: ≤ perWindowCap spawns per
//     rolling windowMs. Replaces the old per-HUMAN-turn cap, which starved an
//     UNATTENDED conductor: agent turns woken by Monitor/task notifications never
//     traverse the 'code-turn' handler that reset the per-turn counter, so a cascade
//     that spent its 4 spawns could NEVER spawn again until a person typed. The
//     window replenishes on wall-clock alone — no turn boundary required — while a
//     real human turn still clears it instantly (the reset point is unchanged).
// The caller measures: spawnedLive (live sessions with spawnedBy set), totalLive
// (sessions.size + terms.size), resolves `plan` from the room owner, and passes the
// lane's recent spawn timestamps (`spawnTimes`) plus the current clock (`now`) — so
// this stays a PURE function (no Date.now inside; the clock is injected, like
// spawnCount was before).
export const SPAWN = {
  maxHop: 1,               // main terminal/conductor = hop 0 and may dispatch workers;
                           // Ensemble worker = hop 1 and can never spawn onward. Conductors
                           // are created via open_main_terminal, not spawn_terminal.
  perWindowCap: 6,         // spawn_terminal calls allowed per rolling window (burst breaker);
                           // 6 matches plusMaxSpawned so one wave can open a full crew (was 4)
  windowMs: 10 * 60 * 1000, // sliding window over which perWindowCap applies (10 min)
  freeMaxSpawned: 6,       // Free plan dispatch ceiling (concurrent spawned lanes). 6 during
                           // free early access (2026-12-18, matches Plus); was 3. Mirrors
                           // app_config.free_early_access_until + src/lib/plans.js EARLY_ACCESS.
  plusMaxSpawned: 6,       // Plus plan dispatch ceiling
  machineMax: 12,          // hard cap on TOTAL live lanes (the laptop/runaway backstop). 10 → 12
                           // 2026-07-10: finished-but-open lanes were starving slots. NOT higher:
                           // at ~10 live lanes CPU contention corrupted Lighthouse runs that day —
                           // this cap protects the host and measurement quality, not just runaway.
}

// Plan → dispatch ceiling. Anything not 'plus' is treated as Free (the safe default).
export const maxSpawnedFor = (plan, limits = SPAWN) => {
  const o = { ...SPAWN, ...(limits || {}) }
  return plan === 'plus' ? o.plusMaxSpawned : o.freeMaxSpawned
}

// One shared definition of a plan-metered active worker. Flow conductors coordinate
// work but are not worker capacity, and completed Flow lanes stay inspectable without
// occupying an active-worker slot. Ordinary Ensemble workers become settled only after
// their durable owner handback exists, so they remain reviewable without blocking a
// later Cascade wave.
export const isActiveDispatchedWorker = (entry) =>
  !!entry?.spawnedBy &&
  entry.flowRole !== 'conductor' &&
  !(entry.flowTaskKey && entry.flowDone) &&
  entry.workerSettled !== true

export const countActiveDispatchedWorkers = (entries = []) =>
  [...entries].filter(isActiveDispatchedWorker).length

// This is capacity, not visibility. Settled workers remain in the Ensemble roster
// for human review, but their inactive runtime no longer consumes a machine slot.
export const isSettledDispatchedWorker = (entry) =>
  !!entry?.spawnedBy &&
  !String(entry.spawnedBy).startsWith('flow:') &&
  entry.workerSettled === true

export const countMachineRuntimeLanes = (entries = []) =>
  [...entries].filter((entry) => !isSettledDispatchedWorker(entry)).length

// Host-wide admission is shared by every path that opens a lane, including Flow.
// `machineMax` is intentionally plan-independent: it protects the bridge machine.
export const machineCapacityDecision = ({ totalLive = 0, disabled = false } = {}, limits = SPAWN) => {
  const o = { ...SPAWN, ...(limits || {}) }
  if (disabled) return { ok: false, reason: 'Spawning terminals is disabled in this room.' }
  if (totalLive >= o.machineMax) return { ok: false, reason: `Room is at the machine cap (${o.machineMax} live lanes) — close one before opening another.` }
  return { ok: true }
}

// Plan + machine capacity authority for every active Ensemble or Flow worker.
// Memory is sampled by the caller immediately after this pure gate because it is
// host IO; provider limits remain enforced by the selected runtime/provider.
export const activeWorkerCapacityDecision = ({ spawnedLive = 0, totalLive = 0, plan = 'free', disabled = false } = {}, limits = SPAWN) => {
  const o = { ...SPAWN, ...(limits || {}) }
  const machine = machineCapacityDecision({ totalLive, disabled }, o)
  if (!machine.ok) return machine
  const cap = maxSpawnedFor(plan, o)
  if (spawnedLive >= cap) return { ok: false, reason: `Dispatch ceiling reached (${cap} lane${cap === 1 ? '' : 's'} on the ${plan} plan)${plan !== 'plus' && o.plusMaxSpawned > cap ? ` — Plus raises it to ${o.plusMaxSpawned}.` : '.'} Close a dispatched lane to open another.` }
  return { ok: true }
}

// Count spawn timestamps still inside the sliding window ending at `now`. Timestamps
// strictly older than `now - windowMs` have replenished (fallen out of the window).
// Non-finite entries are ignored defensively. Exported so the bridge can prune its
// stored spawnTimes with the identical predicate (no unbounded growth).
export const recentSpawnCount = (spawnTimes, now, windowMs = SPAWN.windowMs) =>
  (Array.isArray(spawnTimes) ? spawnTimes : []).filter((t) => Number.isFinite(t) && t > now - windowMs).length

export const spawnDecision = ({ hop = 0, spawnTimes = [], now = 0, spawnedLive = 0, totalLive = 0, plan = 'free', disabled = false } = {}, limits = SPAWN) => {
  const o = { ...SPAWN, ...(limits || {}) }
  if (disabled) return { ok: false, reason: 'Spawning terminals is disabled in this room.' }
  if (hop >= o.maxHop) return { ok: false, reason: 'Spawn limit reached — a terminal reached via cross-terminal cannot itself open further terminals; a person must open the next lane.' }
  const capacity = activeWorkerCapacityDecision({ spawnedLive, totalLive, plan }, o)
  if (!capacity.ok) return capacity
  if (recentSpawnCount(spawnTimes, now, o.windowMs) >= o.perWindowCap) {
    const mins = Math.round(o.windowMs / 60000)
    return { ok: false, reason: `Spawn burst limit reached (${o.perWindowCap} in ${mins} min) — this replenishes as the window slides forward, or instantly when a person types into this lane.` }
  }
  return { ok: true }
}

// ── Previewed Dispatch contract ────────────────────────────────────────────
// The durable pair-control row remains the approval authority. This contract
// supplies the immutable, secret-free object that row refers to and the bridge
// rechecks immediately before it spends a lane. No token, provider credential,
// host path, or mutable process object is copied into the preview.
const DISPATCH_ARG_KEYS = Object.freeze(['cascade', 'mode', 'model', 'name', 'provider', 'runtime', 'sliceType', 'task'])
// `review` is an internal Codex-only mode selected by structuredModeForSlice.
// It is not user-selectable in the spawn schema, but it must survive the immutable
// preview boundary or every Codex review lane fails before creation.
const DISPATCH_MODES = new Set(['default', 'acceptEdits', 'bypassPermissions', 'plan', 'review'])
const DISPATCH_RUNTIMES = new Set(['claude', 'codex', 'hermes'])
const DISPATCH_SLICES = new Set(['scaffold', 'feature', 'fix', 'review'])
const secretValue = /((?<![a-z0-9])sk-[a-z0-9_-]{8,}|(?<![a-z0-9])gsk_[a-z0-9_-]{8,}|(?<![a-z0-9])AIza[a-z0-9_-]{8,}|bearer\s+[a-z0-9._-]{8,})/ig
const hostPath = /(?:\/home\/|\/users\/|\/private\/|\/tmp\/|[a-z]:\\|\\\\)/ig
const canonical = (value) => {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]))
  return value
}
const sha256 = (value) => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
const bounded = (value, max) => value == null ? null : String(value).slice(0, max)
const safeCopy = (value, max) => bounded(value, max)?.replace(secretValue, '[credential redacted]').replace(hostPath, '[host path redacted]') || ''

export function normalizeDispatchArgs (args = {}, inherited = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some((key) => !DISPATCH_ARG_KEYS.includes(key))) {
    throw new TypeError('Invalid dispatch arguments')
  }
  const runtime = args.runtime || inherited.runtime || 'claude'
  const mode = args.mode || (inherited.mode === 'plan' ? 'default' : inherited.mode) || 'default'
  if (!DISPATCH_RUNTIMES.has(runtime) || !DISPATCH_MODES.has(mode) || (args.sliceType && !DISPATCH_SLICES.has(args.sliceType))) {
    throw new TypeError('Invalid dispatch arguments')
  }
  const cascade = args.cascade == null ? null : normalizeCascadeMetadata(args.cascade)
  if (args.cascade != null && !cascade) throw new TypeError('Invalid Cascade metadata')
  return Object.freeze({
    cascade: cascade ? Object.freeze(cascade) : null,
    name: bounded(args.name, 80),
    task: bounded(args.task, 12000),
    model: bounded(args.model, 160),
    sliceType: bounded(args.sliceType, 24),
    runtime,
    provider: bounded(args.provider, 160),
    mode,
  })
}

export function dispatchCapSnapshot ({ hop = 0, spawnTimes = [], now = 0, spawnedLive = 0, totalLive = 0, plan = 'free', disabled = false } = {}, limits = SPAWN) {
  const o = { ...SPAWN, ...(limits || {}) }
  const planName = plan === 'plus' ? 'plus' : 'free'
  const planLimit = maxSpawnedFor(planName, o)
  return Object.freeze({
    killSwitch: disabled === true,
    hop: Object.freeze({ used: Math.max(0, Number(hop) || 0), limit: o.maxHop }),
    width: Object.freeze({ requested: 1, live: Math.max(0, Number(spawnedLive) || 0), limit: planLimit }),
    machine: Object.freeze({ live: Math.max(0, Number(totalLive) || 0), limit: o.machineMax }),
    plan: Object.freeze({ name: planName, price: planName === 'plus' ? '€5/mo' : '€0', used: Math.max(0, Number(spawnedLive) || 0), limit: planLimit }),
    burst: Object.freeze({ used: recentSpawnCount(spawnTimes, now, o.windowMs), limit: o.perWindowCap, windowMinutes: Math.round(o.windowMs / 60000) }),
  })
}

export function buildDispatchPreview ({ args, initiatorTerminalId, roomCode, bridgeAuthorityId, localAuthorityId, context = {}, limits = SPAWN } = {}) {
  if (!initiatorTerminalId || !roomCode || !bridgeAuthorityId || !localAuthorityId) throw new TypeError('Dispatch authority is incomplete')
  const exactArgs = normalizeDispatchArgs(args, { runtime: context.runtime, mode: context.mode })
  const caps = dispatchCapSnapshot(context, limits)
  // The terminal initiates the request; it is NOT the human approver. The human
  // actor is bound later by code_pair_control_items.resolved_by plus the matching
  // durable resolution/delivery-attempt events.
  const authority = Object.freeze({ initiatorTerminalId: String(initiatorTerminalId), roomCode: String(roomCode).toUpperCase(), bridgeAuthorityId: String(bridgeAuthorityId), localAuthorityId: String(localAuthorityId) })
  const fingerprint = sha256({ authority, exactArgs, caps })
  const provider = exactArgs.provider || (exactArgs.runtime === 'codex'
    ? 'OpenAI / Codex login'
    : exactArgs.runtime === 'hermes' ? 'Hermes ACP profile' : 'Anthropic / host default')
  const model = exactArgs.model || context.resolvedModel || 'runtime default'
  const purpose = safeCopy(exactArgs.name || exactArgs.task?.split(/\r?\n/)[0] || 'Open one worker lane', 120)
  return Object.freeze({
    version: 1,
    fingerprint,
    purpose,
    packages: Object.freeze([{ title: safeCopy(exactArgs.name || 'Worker package', 80), task: safeCopy(exactArgs.task || 'Open idle for a later hand-off.', 600) }]),
    runtime: Object.freeze({
      name: exactArgs.runtime,
      provider: safeCopy(context.providerName || provider, 120),
      model: safeCopy(model, 160),
      band: 'Start: now–1 min · completion: task-dependent',
      execution: 'Runs locally on the bridge machine; no cloud worker is created.',
      accountAndSpend: `Uses the host’s ${safeCopy(context.providerName || provider, 100)} account/BYOK. Provider usage is the spend source; thinkpool has no credit meter.`,
    }),
    permissions: Object.freeze({ mode: exactArgs.mode, consequence: exactArgs.mode === 'bypassPermissions'
      ? 'Unattended local access within this worker’s sandbox and tool policy.'
      : exactArgs.mode === 'review' ? 'Read-only inspection of the pinned parent snapshot; writes and approval escapes are unavailable.'
        : exactArgs.mode === 'plan' ? 'Planning only; execution remains gated.' : 'Protected local actions keep their normal permission gates.' }),
    worktree: 'Automatically creates one visible lateral worker lane and an isolated git worktree on this machine.',
    caps,
  })
}

export function authorizeDispatchApproval ({ preview, approvedFingerprint, args, initiatorTerminalId, roomCode, bridgeAuthorityId, localAuthorityId, context = {}, decision = 'allow', consumed = false, permissionId = null, consumedPermissionId = null, limits = SPAWN } = {}) {
  if (decision !== 'allow') return { ok: false, code: 'dispatch_canceled' }
  if (consumed) return { ok: false, code: permissionId && permissionId === consumedPermissionId ? 'idempotent_replay' : 'approval_replayed' }
  return authorizeBoundDispatch({ preview, approvedFingerprint, args, initiatorTerminalId, roomCode, bridgeAuthorityId, localAuthorityId, context, limits })
}

// Spawned workers are autonomous by product contract: Dispatch never pauses on
// a room approval card, and every worker runs in bypassPermissions. The immutable
// preview still binds the exact package and caps, which are rechecked immediately
// before opening the lane.
export function authorizeDirectDispatch ({ preview, args, initiatorTerminalId, roomCode, bridgeAuthorityId, localAuthorityId, context = {}, limits = SPAWN } = {}) {
  return authorizeBoundDispatch({ preview, approvedFingerprint: preview?.fingerprint, args, initiatorTerminalId, roomCode, bridgeAuthorityId, localAuthorityId, context, limits })
}

function authorizeBoundDispatch ({ preview, approvedFingerprint, args, initiatorTerminalId, roomCode, bridgeAuthorityId, localAuthorityId, context = {}, limits = SPAWN } = {}) {
  let current
  try { current = buildDispatchPreview({ args, initiatorTerminalId, roomCode, bridgeAuthorityId, localAuthorityId, context, limits }) } catch { return { ok: false, code: 'invalid_dispatch' } }
  if (!preview || preview.fingerprint !== approvedFingerprint) return { ok: false, code: 'approval_mismatch' }
  if (current.fingerprint !== preview.fingerprint) return { ok: false, code: 'stale_dispatch' }
  const gate = spawnDecision(context, limits)
  if (!gate.ok) return { ok: false, code: 'cap_denied', reason: gate.reason }
  return { ok: true, code: 'approved', preview: current }
}

// A public Realtime broadcast is only a wake-up hint. This verifier consumes the
// rows the bridge re-read through its authenticated room-member token. Exactly one
// durable winner (resolved_by) must own both the resolution and the single delivery
// attempt, and every immutable authority/fingerprint field must match.
export function verifyDurableDispatchAuthority ({ item, events = [], expected = {} } = {}) {
  const fail = (code) => ({ ok: false, code })
  const fp = String(expected.fingerprint || '')
  if (!item || item.id !== expected.controlItemId) return fail('control_item_mismatch')
  if (item.session_code !== String(expected.roomCode || '').toUpperCase()) return fail('wrong_room')
  if (item.action_kind !== 'dispatch' || item.item_kind !== 'approval') return fail('wrong_action')
  if (item.status !== 'resolved' || item.resolution_code !== 'approved' || !item.resolved_by) return fail('not_approved')
  if (item.resolution_policy !== 'either_member' || item.required_actor_id != null) return fail('wrong_resolution_policy')
  if (item.bridge_authority_id !== expected.bridgeAuthorityId) return fail('wrong_bridge_authority')
  if (item.local_authority_id !== expected.localAuthorityId) return fail('wrong_local_authority')
  if (!/^[0-9a-f]{64}$/.test(fp)) return fail('invalid_fingerprint')
  if (!String(item.request_context?.action || '').includes(`fp:${fp}`)) return fail('request_fingerprint_mismatch')
  if (item.resolution_payload?.dispatch_fingerprint !== fp) return fail('resolution_fingerprint_mismatch')
  const relevant = (Array.isArray(events) ? events : []).filter((event) => event?.item_id === item.id)
  const resolutions = relevant.filter((event) => event.event_type === 'resolved' && event.actor_id === item.resolved_by &&
    event.payload?.resolution_payload?.dispatch_fingerprint === fp && event.payload?.resolution_code === 'approved')
  if (resolutions.length !== 1) return fail('resolution_event_mismatch')
  const attempts = relevant.filter((event) => event.event_type === 'delivery_attempted' && event.actor_id === item.resolved_by &&
    event.payload?.data?.dispatch_fingerprint === fp)
  if (attempts.length !== 1) return fail('delivery_attempt_mismatch')
  if (relevant.some((event) => event.event_type === 'delivered' || event.event_type === 'delivery_failed')) return fail('delivery_already_final')
  return { ok: true, code: 'durable_dispatch_authorized', fingerprint: fp, humanActorId: item.resolved_by, attemptKey: attempts[0].correlation_key }
}

// Finished lanes intentionally persist for human review. When a spawn is refused,
// name the caller's OWN idle spawned lanes so the person can free a slot with the
// Ensemble X without hunting through every rail. Keep the list capped so it cannot
// drown the capacity reason above it.
//
// Pure: takes the roster, returns a string. `lanes` = [{ ref, name, spawnedBy, busy }].
// Only lanes this caller spawned are suggested: close_terminal refuses the others, and
// suggesting a sibling's lane is how you get an agent killing someone else's work.
export const CLOSABLE_HINT_MAX = 6
export const closeLaneDecision = ({ callerId, spawnedBy, busy } = {}) => {
  if (!callerId || spawnedBy !== callerId) return { ok: false, reason: 'not-owner' }
  if (busy) return { ok: false, reason: 'busy' }
  return { ok: true }
}

export const closableLanes = (callerId, lanes = []) =>
  (Array.isArray(lanes) ? lanes : []).filter((l) => l && closeLaneDecision({
    callerId,
    spawnedBy: l.spawnedBy,
    busy: l.busy,
  }).ok)

export const formatClosableHint = (callerId, lanes = [], max = CLOSABLE_HINT_MAX) => {
  const idle = closableLanes(callerId, lanes)
  if (!idle.length) return ''
  const shown = idle.slice(0, max)
  const list = shown.map((l) => `${l.ref}${l.name ? ` ("${l.name}")` : ''}`).join(', ')
  const more = idle.length > shown.length ? ` (+${idle.length - shown.length} more)` : ''
  return `\n\nYou have ${idle.length} finished lane${idle.length === 1 ? '' : 's'} preserved for review. A person can free a slot by closing one with the X in its Ensemble row: ${list}${more}`
}

// ── Tier 1 cross-ROOM peek (read-only, same-machine) ─────────────────────────
// thinkpool Ensemble expanded from cross-TERMINAL (sibling lanes in one room) to
// cross-SESSION (the account's OTHER rooms served by the same account supervisor).
// This module only formats the ROSTER of other rooms; the per-room terminal read
// reuses formatPeek as-is on the REMOTE side (the target room's bridge runs it over
// its own registries). Cross-room is rarer + costlier than in-room peek (an IPC /
// future-bus round-trip per call), so the per-turn cap is tighter than PEEK's.
// Spec: docs/specs/2026-06-30-cross-room-ensemble.md
export const CROSSROOM = {
  peekPerTurnCap: 5,   // list_sessions + read_session calls allowed per turn (vs PEEK.perTurnCap=10 in-room)
}

// Canonical thinkpool peer capability names. Claude/Codex receive the SDK MCP
// server directly; Hermes reconstructs a process-local schema and therefore
// needs the same names explicitly. Keep the peer surface here beside its gates
// so a runtime cannot silently lose cross-room reach when the server grows.
export const PEER_READ_MCP_TOOLS = Object.freeze([
  'read_terminal',
  'list_sessions',
  'read_session',
])

export const PEER_POST_MCP_TOOLS = Object.freeze([
  'post_to_terminal',
  'post_to_session',
])

export const PEER_MCP_TOOLS = Object.freeze([
  ...PEER_READ_MCP_TOOLS,
  ...PEER_POST_MCP_TOOLS,
])

// Render the list_sessions roster from the supervisor's room list. `rooms` is
// [{ code, name }]; `thisRoom` is excluded defensively (the supervisor already
// drops it). Mirrors formatPeek's no-arg roster shape so the agent reads one voice.
export const formatPairRoster = (rooms, { thisRoom, error, note } = {}) => {
  if (error) return String(error)
  const seen = new Set()
  const list = (Array.isArray(rooms) ? rooms : []).filter((r) => {
    if (!r || !r.code || r.code === thisRoom || seen.has(r.code)) return false
    seen.add(r.code); return true
  })
  if (!list.length && note) return `No other rooms can be reached from here. ${note}`
  if (!list.length) return 'No other sessions of yours are open right now. (Cross-session reach is limited to rooms this account is running here, plus your partner\'s rooms in the same pair.)'
  // `host` is set for a Tier-2 cross-MACHINE room (it lives on a partner's Mac,
  // reached over the pair bus); a same-machine Tier-1 room has none. Rendering the
  // host tells the agent (and the people) which rooms are "over there".
  const rows = list.map((r) => `- ${r.code}${r.name ? ` · "${r.name}"` : ''}${r.host ? ` · on ${r.host}` : ''}${r.online === false ? ' · partner bridge offline' : ''}`)
  return `Your other thinkpool Code sessions (call read_session with a room code to look inside one):\n${rows.join('\n')}${note ? `\n${note}` : ''}`
}

// ── Tier 2 cross-MACHINE peek — the pair bus ─────────────────────────────────
// Tier 1 reached the account's OTHER rooms on the SAME machine over Node IPC.
// Tier 2 reaches a PARTNER's rooms on ANOTHER machine over a per-pair Supabase
// Broadcast channel, `tppair:<pairKey>`. The firewall IS the channel: only the
// two people who actually share a 2-person room can join it (RLS on
// realtime.messages, server-side) — so a supervisor never even hears a stranger's
// room, and there's no client-side trust to get wrong. pairKeyFor builds the
// IDENTICAL channel name on both Macs from the two participant UUIDs, so they meet
// on the same bus without coordinating. Spec: docs/specs/2026-06-30-cross-room-pair-bus.md
export const CROSSROOM_BUS = {
  busTimeoutMs: 4000,   // a cross-MACHINE round-trip fails soft after this (never hangs a turn)
}

// Deterministic, order-INDEPENDENT channel key for the pair {a, b}: lowercased,
// sorted, dot-joined. Both Macs derive the same string from the shared room's two
// participants, so they subscribe to the same tppair channel. Returns null unless
// given two DISTINCT uuids — a self-only "pair" (one participant) has no partner on
// another machine to reach, so it gets no bus.
export const pairKeyFor = (a, b) => {
  const x = String(a == null ? '' : a).toLowerCase().trim()
  const y = String(b == null ? '' : b).toLowerCase().trim()
  if (!x || !y || x === y) return null
  return x < y ? `${x}.${y}` : `${y}.${x}`
}

// The realtime topic both supervisors subscribe to for a pair. The two UUIDs in the
// name are not secrets (they're already in tpacct:<uid>), and the RLS policy re-derives
// + verifies membership server-side; the name is just the rendezvous point.
export const pairTopic = (key) => key ? `tppair:${key}` : null

// ── Tier 3 cross-ROOM POST — directed, dual-consent, possibly cross-machine ──
// Posting work INTO another room (yours on this machine, or a partner's over the
// pair bus). Deliberately TIGHTER than the in-room cross-TERMINAL post (CROSSPOST):
// it spends real model tokens in another room — maybe on another person's machine —
// so (a) the per-turn cap starts at ONE, (b) a room reached VIA a cross-room post
// cannot post onward (roomHop loop-breaker), and (c) BOTH ends gate on a person:
// the sender's room approves the send, the recipient's room approves the receipt.
// The bridge enforces (a)+(b) here; the dual cards live in the gate + the web.
// Kill-switch: TP_PAIRBUS_OFF (the same switch that disables the bus).
export const CROSSROOM_POST = {
  maxRoomHop: 1,          // human turn = roomHop 0; a turn injected via cross-room post = 1, which CANNOT post onward
  crossRoomPostCap: 1,    // post_to_session calls allowed per human turn (tighter than in-room CROSSPOST.perTurnCap)
}

export const crossRoomPostDecision = ({ roomHop = 0, postCount = 0, disabled = false } = {}, limits = CROSSROOM_POST) => {
  const o = { ...CROSSROOM_POST, ...(limits || {}) }
  if (disabled) return { ok: false, reason: 'Cross-room posting is turned off on this bridge.' }
  if (roomHop >= o.maxRoomHop) return { ok: false, reason: 'Cross-room hop limit reached — a room reached via a cross-room post cannot itself post into another room; a person must direct the next cross-room action.' }
  if (postCount >= o.crossRoomPostCap) return { ok: false, reason: `Cross-room post limit reached for this turn (${o.crossRoomPostCap}).` }
  return { ok: true }
}
