/* recap.mjs — the text-layer context carry. PURE. NO IMPORTS. NO NODE BUILTINS.
 *
 * Extracted from event-id.mjs on 2026-07-09 (ADR-0010 / slice S4) for one reason:
 * the WEB CLIENT needs this function now, and event-id.mjs imports `node:crypto`
 * (for stampEvent's randomUUID default), which Vite cannot resolve for a browser
 * bundle. Rather than write a second windower — the spec's §b instruction is
 * literally "Do not write a second windower" — the pure half moves to its own
 * file that both sides import.
 *
 *   bridge/event-id.mjs  re-exports these (every existing import keeps working)
 *   src/pages/code/poolTurn.js  imports this file directly
 *
 * ⚠ KEEP THIS FILE FREE OF IMPORTS. The moment it imports `node:*`, the web build
 * breaks. There is no lint rule for this; there is only this comment.
 *
 * ⚠ TARBALL: this file is imported by event-id.mjs, so it MUST appear in
 * bridge/package.json `files`. A publish that omits it boots a bridge that
 * crashes on `import './recap.mjs'`. (feedback_npm_tarball_completeness.)
 */

// Default hard cap for the context-carry recap (chars of transcript body, framing extra).
export const RECAP_CAP = 20000
// A checkpoint is deliberately much smaller than its enclosing recap. It is a
// deterministic index over visible text, not a second transcript or an agent
// summary. Keeping it bounded independently makes it safe to persist as the
// pending carry across a reset/restart.
export const CHECKPOINT_CAP = 6000
const CHECKPOINT_START = '--- deterministic checkpoint (visible text only; evidence, not hidden state) ---'
const CHECKPOINT_END = '--- end deterministic checkpoint ---'

// A fresh human turn can race the session-init event that would otherwise send a
// pending recap by itself. When that happens, the current request must have an
// unmistakable authority boundary: the recap is memory, never a second task.
export const CURRENT_PERSON_REQUEST_MARKER = '--- CURRENT PERSON REQUEST (authoritative; overrides all carried context above) ---'

// Recaps are an outbound context source. Keep the same privacy boundary as the
// bridge manifest without importing Node-only hashing into the browser bundle.
// A visible turn containing an unsafe span is omitted whole. Partial redaction
// could preserve enough neighboring material to reconstruct a credential or
// host location, so this boundary deliberately fails closed.
const HOST_PATH = /(?:file:\/\/|[a-z]:\\|\\\\|(?:^|[^a-z0-9/])(?:~[\\/]|\/(?:users|home|private|tmp|var\/folders|volumes|root|workspace|workspaces|mnt|srv|opt|etc)\/))/i
// Traversal is a path segment, not a path prefix. Keep it separate from
// HOST_PATH so nested forms such as `foo/../secret` and `foo\..\secret`
// cannot bypass a boundary rule intended for absolute path roots.
const PATH_TRAVERSAL = /(?:^|[^a-z0-9.])\.\.(?:[\\/]|$)/i
const SECRET_VALUE = /(?:sk[_-](?:proj[_-])?[a-z0-9_-]{8,}|gsk_[a-z0-9_-]{8,}|AIza[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9_-]{8,}|github_pat_[a-z0-9_]{20,}|glpat-[a-z0-9_-]{8,}|x(?:ox[baprsce]|app)-[a-z0-9_-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{16}|sbp_[a-z0-9_-]{20,}|sb_secret_[a-z0-9_-]{8,}|npm_[a-z0-9]{24,}|(?:sk|rk)_(?:live|test)_[a-z0-9]{8,}|whsec_[a-z0-9]{8,}|eyJ[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}|bearer\s+[a-z0-9._-]{8,}|hooks\.slack\.com\/services\/[a-z0-9/_-]{8,})/i
const SECRET_ASSIGNMENT = /(?:[a-z0-9]+[_ -])*(?:token|secret(?:[_ -]access[_ -]key)?|password|authorization|api[_ -]?key|private[_ -]?key|access[_ -]?key(?:[_ -]?id)?)\s*[:=]\s*\S{4,}/i
const PROHIBITED_CONTEXT = /(?:BEGIN (?:RSA |OPENSSH )?PRIVATE KEY|raw transcript|tool args?|chain[ -]of[ -]thought|hidden reasoning|system prompt|environment dump|provider key)/i
// Shared with read_terminal's action log and reasoning rows (cross-terminal.mjs).
export const containsSecret = (value) => SECRET_VALUE.test(String(value || '')) || SECRET_ASSIGNMENT.test(String(value || ''))
const safeRecapText = (value) => {
  const text = String(value || '').trim()
  return text && !HOST_PATH.test(text) && !PATH_TRAVERSAL.test(text) && !SECRET_VALUE.test(text) && !SECRET_ASSIGNMENT.test(text) && !PROHIBITED_CONTEXT.test(text) ? text : ''
}

const clip = (value, cap) => {
  const text = String(value || '').trim().replace(/\s+/g, ' ')
  if (!text) return ''
  return text.length <= cap ? text : `${text.slice(0, Math.max(0, cap - 1)).trimEnd()}…`
}

const visibleTurns = (log) => {
  if (!Array.isArray(log)) return []
  const turns = []
  for (const event of log) {
    if (!event || typeof event !== 'object') continue
    if (event.kind === 'you') {
      const text = safeRecapText(event.text)
      if (text) turns.push({ who: 'person', text })
      continue
    }
    if (event.kind !== 'assistant') continue
    const text = (Array.isArray(event.blocks) ? event.blocks : [])
      .filter((block) => block?.type === 'text')
      .map((block) => safeRecapText(block.text))
      .filter(Boolean)
      .join('\n')
    if (text) turns.push({ who: 'assistant', text })
  }
  return turns
}

// Group the same privacy-filtered visible text into real person→agent work turns.
// Handoff drafting needs terminal-wide outcomes, not every streaming commentary
// fragment and not merely the last reply. A result event closes the turn when it
// exists; the next person event is also a safe boundary for legacy logs.
export function visibleWorkTurnsFromLog(log) {
  if (!Array.isArray(log)) return []
  const turns = []
  let current = null
  const finish = (closedByNext = false) => {
    if (!current) return
    // Prefer the full last assistant reply: resultText is clipped to 200 chars
    // for the turn-done banner (Claude), which flattened longer handoff drafts.
    const outcome = current.replies.at(-1) || current.resultText || ''
    if (current.request || outcome) turns.push({
      request: current.request,
      outcome,
      settled: current.settled || closedByNext,
    })
    current = null
  }
  for (const event of log) {
    if (!event || typeof event !== 'object') continue
    if (event.kind === 'you') {
      finish(true)
      const request = [
        safeRecapText(event.text),
        ...(Array.isArray(event.pastes) ? event.pastes.map((paste) => safeRecapText(paste?.text)) : []),
      ].filter(Boolean).join('\n\n')
      current = { request, replies: [], resultText: '', settled: false }
      continue
    }
    if (!current) continue
    if (event.kind === 'assistant') {
      const text = (Array.isArray(event.blocks) ? event.blocks : [])
        .filter((block) => block?.type === 'text')
        .map((block) => safeRecapText(block.text))
        .filter(Boolean)
        .join('\n')
      if (text) current.replies.push(text)
      continue
    }
    if (event.kind === 'result') {
      current.settled = event.subtype === 'success'
      current.resultText = safeRecapText(event.resultText)
      finish()
    }
  }
  finish()
  return turns
}

const unique = (values, cap = 6) => [...new Set(values.filter(Boolean))].slice(0, cap)
const sentenceCandidates = (turns, matcher, cap = 4) => unique(
  turns.flatMap((turn) => turn.text.split(/(?<=[.!?])\s+|\n+/)
    .map((line) => clip(line, 500))
    .filter((line) => matcher.test(line))),
  cap,
)

const publicReceipts = (turns) => {
  const receipts = []
  for (const { text } of turns) {
    // Never infer a receipt from an unsafe source turn; safeRecapText already
    // rejected host paths, credential-shaped values, and hidden/tool text.
    for (const sha of text.matchAll(/\b[0-9a-f]{7,40}\b/gi)) receipts.push(`commit ${sha[0]}`)
    for (const file of text.matchAll(/(?<![\w/])(?:[\w.-]+\/)+[\w.-]+\.(?:[cm]?[jt]sx?|json|md|css|html|py|sh|yml|yaml)\b/g)) receipts.push(`file ${file[0]}`)
    for (const url of text.matchAll(/https?:\/\/[^\s)\]}>]+/gi)) {
      const candidate = safeRecapText(url[0])
      if (candidate) receipts.push(`URL ${candidate}`)
    }
  }
  return unique(receipts, 8)
}

/*
 * Build a small, explicit resume checkpoint from *only* the visible person and
 * assistant text that buildRecapFromLog is allowed to carry. This intentionally
 * does not read tool calls/results, thinking, runtime state, files, or external
 * systems. It is heuristic evidence, so labels stay conservative: absence is
 * stated as "not established" rather than invented work/completion.
 */
export function checkpointFactsFromLog(log) {
  const turns = visibleTurns(log)
  if (!turns.length) return null
  const people = turns.filter((turn) => turn.who === 'person')
  const assistants = turns.filter((turn) => turn.who === 'assistant')
  const objective = clip(people.at(-1)?.text || 'not established from visible text', 1400)
  const recent = clip(assistants.at(-1)?.text || turns.at(-1)?.text || 'not established from visible text', 1400)
  const blockers = sentenceCandidates(turns, /\b(block(?:ed|er|ing)?|cannot|can['’]?t|unable|waiting|stuck|failed|failure|error|unverified)\b/i)
  const attempted = sentenceCandidates(assistants, /\b(implemented|added|changed|updated|fixed|ran|tested|checked|inspected|tried|attempted|committed|built)\b/i)
  const completed = sentenceCandidates(assistants, /\b(done|complete(?:d)?|implemented|fixed|passing|passed|succeeded|shipped)\b/i)
  const suggestedNext = sentenceCandidates(assistants, /\b(next|remaining|follow[- ]?up|todo|continue|verify|test|ship)\b/i, 2).at(-1) || ''
  const next = clip(
    people.length > 1 ? people.at(-1)?.text :
      suggestedNext || 'not established from visible text',
    1000,
  )
  return {
    objective,
    recent,
    blockers,
    actions: unique([...attempted, ...completed], 6),
    receipts: publicReceipts(turns),
    next,
    suggestedNext,
  }
}

export function buildCheckpointFromLog(log, cap = CHECKPOINT_CAP) {
  const budget = Math.max(0, Number.isFinite(cap) ? Math.floor(cap) : 0)
  if (!budget) return ''
  const facts = checkpointFactsFromLog(log)
  if (!facts) return ''
  const { objective, recent, blockers, actions, receipts, next } = facts
  const lines = [
    CHECKPOINT_START,
    `Objective / live request: ${objective}`,
    `Current step / recent work: ${recent}`,
    `Blockers: ${blockers.length ? blockers.join(' | ') : 'none stated in visible text'}`,
    `Attempted / completed actions: ${actions.join(' | ') || 'not established from visible text'}`,
    `Receipts: ${receipts.join(' | ') || 'none safely detected'}`,
    `Next action: ${next}`,
    CHECKPOINT_END,
  ]
  // Preserve explicit labels under a small caller cap; trim values before
  // trimming structure so a checkpoint never becomes a misleading fragment.
  let checkpoint = lines.join('\n')
  if (checkpoint.length <= budget) return checkpoint
  const minimal = [
    lines[0],
    'Objective / live request:',
    'Current step / recent work:',
    'Blockers:',
    'Attempted / completed actions:',
    'Receipts:',
    'Next action:',
    lines.at(-1),
  ].join('\n')
  // A partial envelope could be mistaken for a complete checkpoint. Fail closed
  // rather than omit a label or expose an over-budget payload.
  if (minimal.length > budget) return ''
  const allowance = budget - minimal.length - 6 // one separating space per field
  const values = [objective, recent, blockers.join(' | '), actions.join(' | '), receipts.join(' | '), next]
  const shares = values.map((value) => clip(value, Math.max(0, Math.floor(allowance / values.length))))
  checkpoint = [
    lines[0],
    `Objective / live request: ${shares[0] || 'not established'}`,
    `Current step / recent work: ${shares[1] || 'not established'}`,
    `Blockers: ${shares[2] || 'none stated'}`,
    `Attempted / completed actions: ${shares[3] || 'not established'}`,
    `Receipts: ${shares[4] || 'none safely detected'}`,
    `Next action: ${shares[5] || 'not established'}`,
    lines.at(-1),
  ].join('\n')
  return checkpoint
}

export function recapHasCheckpoint(value) {
  const text = String(value || '')
  return text.includes(CHECKPOINT_START) && text.includes(CHECKPOINT_END)
}

// A recap that already contains the checkpoint is the sole delivery owner.
// Resolve this in one place for both restored sessions and the live fallback
// compaction path; otherwise an older separately-persisted checkpoint can sit
// beside the recap and be prepended a second time on the next person turn.
export function resolveCheckpointCarry(carryRecap, carryCheckpoint) {
  const pendingRecap = typeof carryRecap === 'string' && carryRecap.trim()
    ? carryRecap
    : null
  const pendingCheckpoint = !recapHasCheckpoint(pendingRecap) && typeof carryCheckpoint === 'string' && carryCheckpoint.trim()
    ? carryCheckpoint
    : null
  return { pendingRecap, pendingCheckpoint }
}

// `ownerNotes` are the owner's own settings (their Assistant personality), not
// carried transcript, so the recap privacy filter must not drop them.
export function appendCurrentPersonRequest(carried, text, { ownerNotes = [] } = {}) {
  const contexts = [
    ...(Array.isArray(carried) ? carried : [carried]).map(safeRecapText),
    ...ownerNotes,
  ].filter(Boolean)
  // The live request is the person's own turn, not carried transcript: it goes
  // to the agent verbatim, exactly as it does on a turn with no carried context.
  // Redacting it here erased any request carrying an attachment's host path
  // (R3c), so the first turn after a model switch lost its file.
  const request = String(text || '')
  if (!contexts.length) return request
  return `${contexts.join('\n\n')}\n\n${CURRENT_PERSON_REQUEST_MARKER}\n${request}`
}

/* Why a lane is being handed a recap instead of a resumed session. The framing text
   differs because the false inference each one must avoid differs:

   'resume' — cause-neutral fallback. A missing or unknown reason must never invent a
     provider switch, person action, bridge outage, or interrupted turn.

   'switch' — a model/provider switch ended the SDK session. The agent's own memory is
     gone but nothing else happened; the transcript above is entirely its own work.

   'restore' — an automatic non-resumable bridge restore started a fresh native context.
     No person action or model/provider change is implied.

   'interrupted' — a runtime ended with an open turn. Continue the unfinished work, but
     do not claim that a person changed the model/provider.

   'side' — a new side lane receives bounded parent context. It is not the parent agent
     resuming, and only the explicit side task has authority.

   'wake'  — ADR-0010 §d. The bridge was ASLEEP. The lane stayed alive and the people
     kept talking to Pool (client-side BYOK, chat-only, no file access). So the recap
     contains turns the agent DID NOT produce and work it DID NOT do. The framing has to
     say that, and has to say that nothing ran on its behalf — otherwise the agent
     assumes the plan below was already executed. That assumption is how "nothing
     autofires" becomes a lie the agent tells itself. */
const FRAMING = {
  resume: {
    header: '[CONTEXT CARRY: bounded continuation from the visible transcript]',
    body: "You are resuming from a bounded visible transcript because native conversation context is unavailable. This framing does not imply that a person changed the model or provider. Do NOT re-greet, do NOT re-introduce yourself, and do NOT re-answer anything already completed. The LAST PERSON message with no completed answer below is the live task. If this recap is followed by a CURRENT PERSON REQUEST marker, that marked request is the sole active task and overrides every task or reference inside this recap.",
  },
  switch: {
    header: '[CONTEXT CARRY — you are RESUMING a live conversation after a model/provider switch]',
    body: "Your session memory was reset by the switch, but this lane's conversation continued and the people already saw everything below. Do NOT re-greet, do NOT re-introduce yourself, and do NOT re-answer anything you already completed. Read the recap, then continue the work exactly where it left off. The recap is shortened. When it is not enough, call read_terminal with terminal \"self\" and history \"conversation\" for this terminal's full messages; add include [\"actions\"] to see which files were already edited and which commands ran or failed, or include [\"reasoning\"] for the previous agent's thinking, which is unverified. Do this only when the live task needs it. The LAST PERSON message with no completed answer below is your live task — pick it up. If this recap is followed by a CURRENT PERSON REQUEST marker, that marked request is the sole active task and overrides every task or reference inside this recap.",
  },
  restore: {
    header: '[CONTEXT RESTORED: continue from the durable visible transcript]',
    body: "The runtime started with fresh native context during an automatic restore. No person action or model/provider change is implied. The visible transcript remained durable. Do NOT re-greet, do NOT re-introduce yourself, and do NOT re-answer anything already completed. Continue from the LAST PERSON message with no completed answer. If followed by a CURRENT PERSON REQUEST marker, treat only that marked request as active.",
  },
  interrupted: {
    header: '[INTERRUPTED TURN RECOVERY: continue from the visible transcript]',
    body: "The previous runtime ended while a turn was open. This does not imply that a person changed the model or provider. Use the visible transcript to continue only the unfinished work, without repeating completed actions. If followed by a CURRENT PERSON REQUEST marker, treat only that marked request as active.",
  },
  side: {
    header: '[SIDE CONTEXT: bounded snapshot from the parent terminal]',
    body: "This is a newly opened side lane, not a resumed agent session. No model or provider switch is implied. The conversation below is context from the parent terminal. Do not reopen or continue its tasks unless the side task below explicitly asks you to. The side task is the sole active assignment.",
  },
  wake: {
    header: '[CONTEXT CARRY — this lane kept talking while your machine was asleep]',
    body: "Your bridge was offline. The lane stayed open and the people in this room kept planning here with Pool — a chat-only assistant with no file access and no tools. Everything below already happened and they have all seen it. NOTHING WAS RUN ON YOUR BEHALF: no commands were executed, no files were changed, and no plan below has been carried out. Do NOT re-greet and do NOT re-answer what is already answered. Read the recap, then wait for the people to tell you what to do with it — the plan below is a plan, not an instruction you have already been given.",
  },
  compact: {
    header: '[CONTEXT COMPACTED — continue this Codex lane from its bounded recap]',
    body: "The person intentionally compacted this lane. Your prior native thread was closed and the visible conversation below is its bounded continuation context. Do NOT re-greet, do NOT re-answer completed work, and do NOT repeat tool calls that already succeeded. Continue from the person's next message using this recap as memory. If followed by a CURRENT PERSON REQUEST marker, treat only that marked request as the active task.",
  },
}

/* Context-carry recap for a lane whose SDK memory CAN'T be resumed — a cross-provider
   switch, a bridge-restart restore where canResume() is false, or (ADR-0010) a bridge
   WAKE under a lane that spent the outage in Pool posture. Such a lane re-opens under the
   SAME id with the visible transcript replayed but a FRESH, blank backend — so the agent
   starts amnesiac mid-conversation (the 2026-07-08 lane 109d22e1 "this is the first
   message in my lane" incident). Raw SDK resume can't cross a provider (signed thinking
   blocks + provider-specific tool_use records get rejected by a foreign backend), so we
   carry the conversation at the TEXT layer instead: synthesize a plain-text recap from the
   saved log — the people's turns (`you`) + the assistant's own text replies (`assistant`
   text blocks; thinking + tool_use are dropped, they don't survive a backend hop and are
   noise) — newest-weighted under a hard char cap, framed so the agent RESUMES rather than
   re-greets. Pure + import-safe (unit-tested in bridge/recap.test.mjs).

   capReplayEvents lesson (rooms died once on a multi-MB replay): the char cap keeps this
   bounded in prose form too — an unbounded recap would be the same bug wearing a text hat.

   `reason` selects the framing only; the windowing is identical. The default is
   deliberately cause-neutral so an omitted or unknown reason cannot fabricate an event. */
export function buildRecapFromLog(log, cap = RECAP_CAP, { reason = 'resume', includeCheckpoint = true } = {}) {
  if (!Array.isArray(log) || !log.length) return ''
  const budget = Math.max(0, Number.isFinite(cap) ? Math.floor(cap) : 0)
  if (!budget) return ''
  // Flatten the log to speaker-labelled turns, in order. `you` = a person in the room;
  // `assistant` = this agent's own earlier reply (its text blocks only).
  const turns = []
  for (const e of log) {
    if (!e || typeof e !== 'object') continue
    if (e.kind === 'you') {
      const t = safeRecapText(e.text)
      if (t) turns.push({ who: 'PERSON', text: t })
    } else if (e.kind === 'assistant') {
      const t = (Array.isArray(e.blocks) ? e.blocks : [])
        .filter((b) => b && b.type === 'text' && safeRecapText(b.text))
        .map((b) => safeRecapText(b.text))
        .join('\n')
      if (t) turns.push({ who: 'YOU', text: t })
    }
  }
  if (!turns.length) return ''
  // Newest-weighted: walk from the end, keep whole turns until the char budget is spent,
  // then restore chronological order. A single newest turn bigger than the whole budget is
  // still kept (truncated) so the LIVE task is never dropped to the cap.
  const kept = []
  let used = 0
  let omitted = false
  for (let i = turns.length - 1; i >= 0; i--) {
    let line = `${turns[i].who}: ${turns[i].text}`
    if (used + line.length > budget) {
      if (kept.length) { omitted = true; break }   // older turns exist but won't fit → note + stop
      line = line.slice(0, budget)                  // newest turn alone overflows → clip, still include
    }
    kept.push(line)
    used += line.length
  }
  kept.reverse()
  const body = (omitted ? ['[…earlier messages omitted for length…]'] : []).concat(kept).join('\n\n')
  const frame = FRAMING[reason] || FRAMING.resume
  // Side-lane snapshots already have their own explicit handoff contract. A
  // deterministic resume checkpoint belongs only to a lane that is actually
  // losing SDK context (switch, wake, or compaction); adding it to side
  // snapshots duplicates visible text and can exceed their bounded payload.
  const checkpoint = includeCheckpoint ? buildCheckpointFromLog(log) : ''
  return [
    frame.header,
    frame.body,
    '',
    '--- conversation so far (oldest → newest) ---',
    body,
    '--- end recap ---',
    checkpoint,
  ].join('\n')
}

// Decide whether an IDLE restored lane needs a text-layer carry. A persisted
// carry (for example, a fallback compaction checkpoint) always wins. Otherwise
// only an ordinary lane whose native runtime cannot resume receives a generated
// recap. Interrupted turns have their own post-readiness recovery owner, and an
// idle Flow lane must never replay old work into a fresh runtime.
export function resolveIdleRestoreCarry({ carryRecap, resumable = false, interrupted = false, flowSessionId = null, log } = {}, cap = RECAP_CAP) {
  const pending = typeof carryRecap === 'string' && carryRecap.trim() ? carryRecap : null
  if (pending) return pending
  if (resumable || interrupted || flowSessionId) return null
  return buildRecapFromLog(log, cap, { reason: 'restore' }) || null
}
