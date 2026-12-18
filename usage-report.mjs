// usage-report.mjs — the /usage and /credits control lines, per runtime.
//
// WHY EVERY FOLLOW-UP LINE CARRIES ITS OWN cid. The room client dedupes transcript
// events by cid on BOTH paths: live (room.jsx `s.events.find(x => x.cid === evt.cid)`
// → "already shown optimistically", drop) and replay (seedStruct.js `emitted.has(cid)`).
// /usage used to emit two or three `control` lines that all inherited the typed
// command's cid, so only the first ever rendered: the token line landed and the plan
// meters (5h / weekly / per-model) were silently discarded on every device. Persisted
// proof: a Codex lane's events.jsonl with seq 1,2,3 all on one cid (2026-10-07). The
// bridge acks the typed command separately (`code-turn-ack`, before dispatch), so no
// line needs to share that cid. Minting one per line is the whole fix for the drop.
//
// Pure orchestration: every formatter it calls is unit-tested elsewhere; this module
// is tested for the line sequence and cid uniqueness (usage-report.test.mjs).

import { randomUUID } from 'node:crypto'
import { usageReportLine, codexUsageReportLine } from './event-id.mjs'
import { planLineFromRateLimit } from './plan-meters.mjs'
import { claudeRateLimitLine, claudeRateLimitReport } from './claude-limits.mjs'
import { codexAccountUsageLine, codexCreditsReportLine, codexLimitReportLine } from './codex-commands.mjs'

export const HERMES_METERS_LINE = 'Hermes provider meters are not published over ACP · /credits shows the Nous balance'

const liner = (ctlLine, newCid) => (text) => { if (text) ctlLine(text, { cid: newCid() }) }

// /usage. Resolves once every line that can be stated has been emitted. Never throws:
// a slow or dead meter source degrades to its honest "unavailable" line.
export async function usageReport({ runtime, model, log, session, ctlLine, newCid = randomUUID }) {
  const line = liner(ctlLine, newCid)
  if (runtime === 'codex') {
    line(codexUsageReportLine(model, session?.usageSnapshot))
    try {
      const report = await session?.accountUsage?.()
      line(codexAccountUsageLine(report?.usage))
      line(codexLimitReportLine(report?.limits))
      line(codexCreditsReportLine(report?.limits))
    } catch { line('Codex provider limits unavailable') }
    return
  }
  if (runtime === 'hermes') {
    // Hermes result events carry real per-turn usage, so the lane token line is true
    // for any model it runs. The Claude plan meters are NOT: they belong to the host's
    // Claude subscription, not to this lane's Nous provider, so they stay off here.
    line(usageReportLine(model, log, { runtime }))
    line(HERMES_METERS_LINE)
    return
  }
  if (runtime === 'antigravity') {
    // Antigravity reports per-turn tokens; its Google plan or Gemini API quota is not
    // exposed over ACP, and the Claude plan meters belong to a different account.
    line(usageReportLine(model, log, { runtime }))
    line(ANTIGRAVITY_METERS_LINE)
    return
  }
  line(usageReportLine(model, log))
  // Plan meters come from Claude Code's own rate_limit_event (plan-meters.mjs). The
  // bridge never reads the Claude login to fetch them. Before the first model response
  // there is no snapshot, so the SDK report line says exactly that.
  const info = session?.rateLimit || null
  const plan = planLineFromRateLimit(info)
  if (plan) { line(plan); line(claudeRateLimitLine(info)) } else line(claudeRateLimitReport(info))
}

// /credits. A Claude subscription has plan limits, not a balance; Codex has a balance.
export const ANTIGRAVITY_METERS_LINE = 'Antigravity limits are not reported to thinkpool; check aistudio.google.com (API key) or your Google AI plan'

export async function creditsReport({ runtime, session, ctlLine, newCid = randomUUID }) {
  const line = liner(ctlLine, newCid)
  if (runtime === 'claude') {
    line(claudeRateLimitReport(session?.rateLimit))
    line(planLineFromRateLimit(session?.rateLimit))
    return
  }
  if (runtime !== 'codex' || typeof session?.accountUsage !== 'function') {
    line('Credit balance is unavailable for this runtime; use /usage for provider limits')
    return
  }
  try { line(codexCreditsReportLine((await session.accountUsage())?.limits)) } catch { line('Codex credits unavailable for this account') }
}
