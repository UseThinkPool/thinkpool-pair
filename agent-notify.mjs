/* ─────────────────────────────────────────────────────────────
   bridge/agent-notify.mjs — the PURE decision layer for agent push events.

   The bridge is the only process that knows a turn ended or a permission
   card went unanswered. It can't call /api/notify-code directly (that
   endpoint is webhook-secret-gated and this is a published npm package), so
   it writes a compact `__agent` row into code_messages and lets the existing
   push_notify_on_code_message trigger fan it out.

   Everything that DECIDES whether to write such a row lives here, with no
   I/O, so bridge/agent-notify.test.mjs can exercise it without a room, a
   socket, or a wall clock.

   Spec: docs/specs/2026-07-09-code-notifications-rework.md (Slice 3)
   ───────────────────────────────────────────────────────────── */

// A turn shorter than this means somebody was almost certainly watching it —
// pushing "done" 4 seconds after they hit enter is noise, not news.
export const DEFAULT_MIN_TURN_MS = 30_000

// How long a permission card may sit unanswered before we assume nobody is
// looking at the room and push. Short enough to be useful, long enough that
// the common case (you're right there, you click it) never fires.
export const DEFAULT_PERM_GRACE_MS = 20_000

// Push copy is a banner, not a transcript.
export const SUMMARY_MAX = 200

/* A lane is USER-FACING when a human opened it and is waiting on it.
   - spawnedBy: a Dispatch worker lane an agent fanned out. Its owner is
     another agent; the human never asked for it directly.
   - flowTaskKey: a Flow slice lane. Same reasoning — the conductor collects
     it, and a 12-lane flow would fan 12 banners at one person.
   - scheduleRunId: an Automations background runtime. Its state belongs to the
     virtual Automations surface, never the room terminal notification rail.
   Both run in inherited/bypass modes almost always, so they also rarely
   raise permission cards. The conductor lane itself (flowSessionId but no
   flowTaskKey) IS user-facing — that's the one a human is watching. */
export function isUserFacingLane(entry) {
  if (!entry) return false
  return !entry.spawnedBy && !entry.flowTaskKey && !entry.scheduleRunId
}

/* Collapse whitespace, clip, ellipsize. Never throws on non-strings. */
export function clipSummary(text, max = SUMMARY_MAX) {
  if (text == null) return ''
  const s = String(text).replace(/\s+/g, ' ').trim()
  if (s.length <= max) return s
  return s.slice(0, max).replace(/\s+\S*$/, '').trimEnd() + '…'
}

/* Should a settled turn produce a `turn-done` event row?

   No when: the lane isn't user-facing · the user pressed Stop (subtype
   'aborted' — they know it's over, they're the one who ended it) · the turn
   was short enough that somebody was plainly watching · we never saw the
   turn start (startedAt null → a stray `error` event outside any turn, e.g.
   the SDK-regression warning emitted at init).

   `error` turns DO notify — with the same neutral copy as a success. Max's
   call: "the agent stopped" is the news; the reason is in the room. */
export function shouldNotifyTurnDone({ entry, subtype, startedAt, now, minTurnMs = DEFAULT_MIN_TURN_MS }) {
  if (!shouldRecordTurnDone({ entry, subtype, startedAt, now })) return false
  return (now - startedAt) >= minTurnMs
}

// Every user-facing settle is durable realtime evidence for the in-app rail.
// The older 30s threshold remains only a PUSH eligibility rule; using it as the
// write gate made short turns in another session invisible to the web app.
export function shouldRecordTurnDone({ entry, subtype, startedAt, now }) {
  if (!isUserFacingLane(entry)) return false
  if (subtype === 'aborted') return false
  if (!startedAt) return false
  return Number.isFinite(now)
}

/* The one-line "what is it asking me" for a permission card.
   AskUserQuestion cards carry `questions`; ordinary tool cards degrade to
   `<ToolName> <first meaningful arg>`, matching the local stderr line. */
export function permissionSummary(payload) {
  const p = payload || {}
  const qs = Array.isArray(p.questions) ? p.questions.map(q => q?.question).filter(Boolean) : []
  if (qs.length) return clipSummary(qs.join(' / '))
  if (p.risk === 'plan') return clipSummary(p.plan ? `Plan ready: ${p.plan}` : 'A plan is ready for review')
  const i = p.input
  const arg = i && (i.command || i.file_path || i.path || i.pattern || i.url || i.query || i.description)
  const name = p.toolName || 'A tool'
  return clipSummary(arg ? `${name} ${arg}` : name)
}

/* Per-session permission-card notifier.

   arm(id, payload)  — a card was raised. Start the grace timer.
   resolve(id)       — the card was answered (human click, mode-flip
                       auto-approval, or a drain-to-deny). If its timer had
                       already FIRED we pushed a banner, so retract it.
   clearAll()        — turn ended / session died. Every outstanding card is
                       dead; retract anything we announced.

   Timers are injected so the unit test drives them synchronously. onFire /
   onRetract are fire-and-forget (they end up as REST inserts); a throw in
   either must never take the bridge down. */
export function createPermNotifier({
  graceMs = DEFAULT_PERM_GRACE_MS,
  onArm = () => {},
  onFire = () => {},
  onRetract = () => {},
  onResolve = () => {},
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const cards = new Map()   // id → { timer, fired, payload }
  const safe = (fn, id, payload) => { try { fn(id, payload) } catch { /* never break the turn */ } }

  const settle = (id) => {
    const rec = cards.get(id)
    if (!rec) return
    if (rec.timer) { try { clearTimer(rec.timer) } catch { /* noop */ } }
    cards.delete(id)
    if (rec.fired) safe(onRetract, id, rec.payload)
    safe(onResolve, id, rec.payload)
  }

  return {
    arm(id, payload) {
      if (!id || cards.has(id)) return
      const rec = { timer: null, fired: false, payload }
      safe(onArm, id, payload)
      rec.timer = setTimer(() => {
        rec.timer = null
        rec.fired = true
        safe(onFire, id, payload)
      }, graceMs)
      // Never hold the process open on a permission timer.
      try { rec.timer?.unref?.() } catch { /* not a node timer (test double) */ }
      cards.set(id, rec)
    },
    resolve: settle,
    // `keep` lets a soft drain (turn end, Stop, plan mode) leave still-live
    // optional cards armed: clearAll({ keep: Set<id> }).
    clearAll({ keep } = {}) {
      const kept = keep instanceof Set ? keep : new Set(keep ? [...keep] : [])
      for (const id of [...cards.keys()]) {
        if (!kept.has(id)) settle(id)
      }
    },
    // test/debug introspection only
    size: () => cards.size,
    fired: (id) => !!cards.get(id)?.fired,
  }
}
