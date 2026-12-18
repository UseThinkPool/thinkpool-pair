// Durable, bridge-local execution for the deliberately small unattended-run V1.
// This module owns no credentials and never executes a provider itself: it admits a
// pre-bound schedule, asks the database to fence one occurrence, then lets bridge.mjs
// open a private background runtime owned by the virtual Automations surface.

import { randomUUID } from 'node:crypto'
import { SPAWN, spawnDecision } from './cross-terminal.mjs'

const RUN_KINDS = new Set(['once', 'daily', 'weekly'])
const RUNTIMES = new Set(['claude', 'codex', 'hermes'])
const OUTCOMES = new Set(['delivered', 'needs_decision', 'failed', 'canceled'])
const REF_TYPES = new Set(['artifact', 'preview', 'commit', 'test', 'flow_task', 'control_item'])
const SECRET = /(?:sk-[a-z0-9_-]{8,}|gsk_[a-z0-9_-]{8,}|AIza[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|xox[baprs]-[a-z0-9-]{10,}|AKIA[0-9A-Z]{16}|sbp_[a-z0-9]{20,}|eyJ[a-z0-9_-]{16,}\.[a-z0-9_-]{16,}\.[a-z0-9_-]{8,}|bearer\s+[a-z0-9._-]{16,}|(?:token|secret|api[_-]?key|authorization)\s*=)/i
const HOST_PATH = /(?:^|\s)(?:~\/|\/Users\/|\/home\/|\/private\/|\/tmp\/|[A-Za-z]:\\|\.\.[\\/])/i
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,159}$/
const SAFE_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]*(?:\/[A-Za-z0-9][A-Za-z0-9._:@-]*)*$/
const OUTCOME_CODE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/
const formatterCache = new Map()
const INTERVAL_MINUTES = new Set([15, 30, 60])

export const isScheduledBackgroundRuntime = (entry) => Boolean(
  entry && typeof entry.scheduleRunId === 'string' && SAFE_ID.test(entry.scheduleRunId),
)

// This is deliberately opt-in. A packaged bridge with schedules in its database
// remains inert unless its owner explicitly enables unattended execution.
export const scheduledRunsEnabled = (value = process.env.TP_SCHEDULED_RUNS_ENABLED) => value === '1'
// Secret-free room projection. Clients need only the host owner's opt-in state,
// never the scheduler's authentication, lease/fencing, or execution internals.
export const scheduledRunsCapability = (value = process.env.TP_SCHEDULED_RUNS_ENABLED) => Object.freeze({
  enabled: scheduledRunsEnabled(value),
})

// A due occurrence must remain untouched until the bridge can actually host its
// runtime. Database claim/open advances the schedule, so every transient local
// gate belongs before that durable boundary. The returned composite lease lets
// pollDueScheduledRuns release both reservations on every pre-start failure,
// while a successfully opened terminal assumes ownership of them.
export async function admitScheduledRunExecution ({
  terminalId,
  localAdmission,
  memoryAdmission,
  acquireHost,
  acquireScheduled,
  releaseHost,
} = {}) {
  if (typeof terminalId !== 'string' || !SAFE_ID.test(terminalId)) return { ok: false, code: 'terminal_id_unavailable' }
  if (typeof localAdmission !== 'function' || typeof memoryAdmission !== 'function' || typeof acquireHost !== 'function' || typeof acquireScheduled !== 'function' || typeof releaseHost !== 'function') {
    return { ok: false, code: 'spawn_admission_unavailable' }
  }
  let local = null
  try { local = await localAdmission() } catch { local = null }
  if (!local?.ok) return local || { ok: false, code: 'spawn_not_admitted' }

  let memory = null
  try { memory = await memoryAdmission() } catch { memory = null }
  if (!memory?.ok) return memory || { ok: false, code: 'host_memory_unavailable' }

  let host = null
  try { host = await acquireHost() } catch { host = null }
  if (!host?.ok) return host || { ok: false, code: 'capacity_authority_unavailable' }

  let scheduled = null
  try { scheduled = await acquireScheduled() } catch { scheduled = null }
  if (!scheduled?.ok || !scheduled.lease) {
    try { await releaseHost(terminalId) } catch { /* process exit still releases host capacity */ }
    return scheduled || { ok: false, code: 'scheduled_admission_unavailable' }
  }
  return {
    ok: true,
    code: 'admitted',
    lease: { terminalId, scheduled: scheduled.lease },
  }
}

export async function releaseScheduledRunExecution (lease, { releaseScheduled, releaseHost } = {}) {
  if (!lease?.scheduled || typeof lease.terminalId !== 'string' || typeof releaseScheduled !== 'function' || typeof releaseHost !== 'function') {
    return { ok: false, code: 'invalid_execution_lease' }
  }
  let result = null
  try { result = await releaseScheduled(lease.scheduled) } catch { result = null }
  try { await releaseHost(lease.terminalId) } catch { /* process exit still releases host capacity */ }
  return result || { ok: false, code: 'scheduled_release_failed' }
}

const text = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max && !SECRET.test(value) && !HOST_PATH.test(value)
const date = (value) => value instanceof Date ? value : new Date(value)
const validDate = (value) => !Number.isNaN(date(value).getTime())
const timeParts = (zone, at) => {
  let formatter = formatterCache.get(zone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', { timeZone: zone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    formatterCache.set(zone, formatter)
  }
  const parts = Object.fromEntries(formatter.formatToParts(at).filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]))
  return { weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday), time: `${parts.hour}:${parts.minute}` }
}

export function scheduleValidationError (input = {}) {
  if (!input || typeof input !== 'object' || !RUN_KINDS.has(input.kind)) return 'invalid_kind'
  if (!text(input.title, 120) || !text(input.prompt, 12_000)) return 'unsafe_or_invalid_text'
  if (!RUNTIMES.has(input.runtime)) return 'invalid_runtime'
  if (input.provider != null && (!text(input.provider, 80) || !SAFE_ID.test(input.provider))) return 'invalid_provider'
  if (input.model != null && (!text(input.model, 160) || !SAFE_MODEL_ID.test(input.model))) return 'invalid_model'
  if (!Number.isInteger(input.maxRuntimeMinutes) || input.maxRuntimeMinutes < 1 || input.maxRuntimeMinutes > 30) return 'invalid_max_runtime'
  try { new Intl.DateTimeFormat('en', { timeZone: input.timezone }) } catch { return 'invalid_timezone' }
  if (input.kind === 'once' && !validDate(input.at)) return 'invalid_once_time'
  if (input.intervalMinutes != null && (input.kind !== 'daily' || !INTERVAL_MINUTES.has(input.intervalMinutes))) return 'invalid_interval'
  if (input.kind !== 'once' && !/^\d{2}:\d{2}$/.test(input.time) || input.kind !== 'once' && (Number(input.time.slice(0, 2)) > 23 || Number(input.time.slice(3)) > 59)) return 'invalid_local_time'
  if (input.kind === 'weekly' && (!Number.isInteger(input.weekday) || input.weekday < 0 || input.weekday > 6)) return 'invalid_weekday'
  return null
}

export function normalizeSchedule (input = {}, now = new Date()) {
  const error = scheduleValidationError(input)
  if (error) return Object.freeze({ ok: false, code: error })
  const normalized = {
    kind: input.kind, title: input.title.trim(), prompt: input.prompt.trim(), runtime: input.runtime,
    provider: input.provider || null, model: input.model || null, timezone: input.timezone,
    maxRuntimeMinutes: input.maxRuntimeMinutes, ...(input.kind === 'once'
      ? { at: date(input.at).toISOString() }
      : { time: input.time, ...(input.kind === 'weekly' ? { weekday: input.weekday } : {}), ...(input.intervalMinutes ? { interval_minutes: input.intervalMinutes } : {}) }),
  }
  const nextRunAt = nextScheduledAt(normalized, now)
  if (!nextRunAt) return Object.freeze({ ok: false, code: 'schedule_exhausted' })
  return Object.freeze({ ok: true, value: Object.freeze(normalized), nextRunAt: nextRunAt.toISOString() })
}

// Search minute boundaries in local calendar time. This is intentionally a small,
// deterministic preset scheduler: nonexistent DST minutes are skipped, repeated minutes
// choose the first future instant, and raw cron is not accepted anywhere.
export function nextScheduledAt (schedule, after = new Date()) {
  if (schedule?.kind === 'once') {
    const once = date(schedule.at)
    return validDate(once) && once.getTime() > date(after).getTime() ? once : null
  }
  const intervalMinutes = Number(schedule?.interval_minutes)
  if (INTERVAL_MINUTES.has(intervalMinutes)) {
    return new Date(date(after).getTime() + intervalMinutes * 60_000)
  }
  const start = Math.floor(date(after).getTime() / 60_000) * 60_000 + 60_000
  for (let ms = start, end = start + 400 * 86_400_000; ms < end; ms += 60_000) {
    const local = timeParts(schedule.timezone, new Date(ms))
    if (local.time === schedule.time && (schedule.kind === 'daily' || local.weekday === schedule.weekday)) return new Date(ms)
  }
  return null
}

export function classifyRunOutcome ({ result = null, evidenceRefs = [], pendingControls = [], runId = null, canceled = false } = {}) {
  // A hard runtime ceiling is the terminal outcome even if the aborted runtime
  // still has a pending permission or produced earlier evidence.
  if (result?.subtype === 'runtime_limit') return Object.freeze({ outcome: 'failed', code: 'runtime_limit' })
  if (canceled || ['aborted', 'canceled', 'cancelled', 'interrupted'].includes(result?.subtype)) return Object.freeze({ outcome: 'canceled', code: 'canceled' })
  const evidence = (Array.isArray(evidenceRefs) ? evidenceRefs : []).filter((ref) => ref && REF_TYPES.has(ref.type) && typeof ref.id === 'string' && SAFE_ID.test(ref.id)).slice(0, 16)
  if (evidence.length) return Object.freeze({ outcome: 'delivered', code: 'evidence_delivered', evidence })
  const pending = (Array.isArray(pendingControls) ? pendingControls : []).find((item) =>
    item?.status === 'pending' && item?.id && item?.request_context?.run_id &&
    (!runId || item.request_context.run_id === runId) &&
    Number.isSafeInteger(Number(item.source_event_from_seq)))
  if (pending) return Object.freeze({ outcome: 'needs_decision', code: 'pending_pair_control', controlItemId: pending.id })
  if (result?.subtype === 'success') return Object.freeze({ outcome: 'failed', code: 'missing_deliverable' })
  return Object.freeze({ outcome: 'failed', code: result?.subtype || 'runtime_failed' })
}

const sanitizedEvidence = (refs) => (Array.isArray(refs) ? refs : [])
  .filter((ref) => ref && REF_TYPES.has(ref.type) && typeof ref.id === 'string' && SAFE_ID.test(ref.id))
  .slice(0, 16)
  .map((ref) => Object.freeze({ type: ref.type, id: ref.id }))

// The host outbox persists only the minimum replayable intent. Never persist
// result text, permission input, prompts, credentials, endpoints, or host paths.
export function sanitizeScheduledOutcomeIntent (input = {}) {
  const { runId, result = null, evidenceRefs = [], canceled = false } = input && typeof input === 'object' ? input : {}
  if (typeof runId !== 'string' || !SAFE_ID.test(runId)) return null
  const subtype = typeof result?.subtype === 'string' && OUTCOME_CODE.test(result.subtype) ? result.subtype : 'runtime_failed'
  return Object.freeze({
    runId,
    result: Object.freeze({ subtype }),
    evidenceRefs: Object.freeze(sanitizedEvidence(evidenceRefs)),
    canceled: canceled === true,
  })
}

// A restored result/decision outbox owns the occurrence until its idempotent
// database finish is acknowledged. An elapsed runtime deadline must not replace
// that already-chosen outcome, and the scheduler must not expire occurrences
// while any such durable intent is still awaiting reconciliation.
export function scheduledRunDeadlineRequired ({ runId, deadlineAt, outcomeRecorded = false, outcomePending = null } = {}) {
  return Boolean(runId && Number.isFinite(deadlineAt) && !outcomeRecorded && !outcomePending)
}
export function scheduledOutcomeReconciliationComplete (pendingOutcomes = []) {
  return Array.isArray(pendingOutcomes) && pendingOutcomes.length === 0
}

// Scheduled runs share the ordinary spawn kill-switch, machine cap, and burst
// window, but are not Ensemble dispatches and therefore never consume a plan
// quota. The returned window is pruned and bounded; callers persist it only when
// ok=true.
export function scheduledRunSpawnAdmission ({ spawnTimes = [], now = Date.now(), totalLive = 0, disabled = false } = {}, limits = SPAWN) {
  const o = { ...SPAWN, ...(limits || {}) }
  const recent = (Array.isArray(spawnTimes) ? spawnTimes : [])
    .filter((value) => Number.isFinite(value) && value > now - o.windowMs)
    .slice(-(o.perWindowCap || 1))
  const gate = spawnDecision({
    hop: 0,
    spawnTimes: recent,
    now,
    spawnedLive: 0,
    totalLive,
    plan: 'free',
    disabled,
  }, o)
  return Object.freeze({
    ...gate,
    spawnTimes: Object.freeze(gate.ok ? [...recent, now].slice(-o.perWindowCap) : recent),
  })
}

export function preflightScheduledRun ({ schedule, occurrence, ownerId, bridgeId, bridgeFencing, providerAvailable, capsOk = true, now = new Date() } = {}) {
  if (!schedule?.enabled) return Object.freeze({ ok: false, code: 'schedule_disabled' })
  if (!occurrence?.id || occurrence.schedule_revision !== schedule.revision) return Object.freeze({ ok: false, code: 'stale_schedule_revision' })
  if (!ownerId || !bridgeId || !Number.isSafeInteger(bridgeFencing) || bridgeFencing < 1 || occurrence.owner_id !== ownerId || occurrence.bridge_id !== bridgeId || occurrence.bridge_fencing !== bridgeFencing) return Object.freeze({ ok: false, code: 'owner_bridge_mismatch' })
  if (!capsOk) return Object.freeze({ ok: false, code: 'runtime_cap_exceeded' })
  if (typeof providerAvailable !== 'function' || !providerAvailable(schedule)) return Object.freeze({ ok: false, code: 'provider_unavailable' })
  if (!occurrence.lease_expires_at || date(occurrence.lease_expires_at).getTime() <= date(now).getTime()) return Object.freeze({ ok: false, code: 'lease_expired' })
  return Object.freeze({ ok: true, code: 'admitted' })
}

const rpc = async ({ fetchImpl, supabaseUrl, headers, name, body }) => {
  const response = await fetchImpl(`${String(supabaseUrl).replace(/\/$/, '')}/rest/v1/rpc/${name}`, { method: 'POST', headers, body: JSON.stringify(body) })
  if (!response?.ok) throw new Error(`${name}_failed`)
  return response.json()
}

export async function pollDueScheduledRuns ({ enabled = false, fetchImpl = globalThis.fetch, supabaseUrl, anonKey, token, roomCode, bridgeId, bridgeFencing, ownerId, providerAvailable, openTerminal, admitRun, releaseRun, makeTerminalId = randomUUID, capsOk = () => true, now = new Date() } = {}) {
  if (!enabled) return Object.freeze({ ok: false, code: 'feature_disabled', runs: [] })
  if (typeof fetchImpl !== 'function' || !supabaseUrl || !anonKey || !token || !roomCode || !bridgeId || !Number.isSafeInteger(bridgeFencing) || bridgeFencing < 1 || !ownerId || typeof openTerminal !== 'function' || typeof admitRun !== 'function' || typeof releaseRun !== 'function' || typeof makeTerminalId !== 'function') return Object.freeze({ ok: false, code: 'runner_unavailable', runs: [] })
  const headers = { apikey: anonKey, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  const normalizedRoomCode = String(roomCode).trim().toUpperCase()
  try {
    // An opened row can outlive its local terminal if the room process dies in
    // the durable-open/local-open gap. Once its lease (runtime ceiling + grace)
    // expires, turn that ambiguity into one explicit failure instead of leaving
    // the occurrence permanently "running".
    const expired = await rpc({ fetchImpl, supabaseUrl, headers, name: 'expire_code_scheduled_runs', body: {
      p_room_code: normalizedRoomCode, p_bridge_id: bridgeId, p_bridge_fencing: bridgeFencing, p_limit: 24,
    } })
    if (!expired?.ok) throw new Error('expire_code_scheduled_runs_failed')
    const due = await rpc({ fetchImpl, supabaseUrl, headers, name: 'list_due_code_schedules', body: {
      p_room_code: normalizedRoomCode, p_limit: 12,
    } })
    const runs = []
    for (const schedule of Array.isArray(due) ? due : []) {
      if (String(schedule?.session_code || '').trim().toUpperCase() !== normalizedRoomCode) {
        runs.push({ scheduleId: schedule?.id, code: 'room_scope_mismatch' })
        continue
      }
      // Owner-only automations: the room owner's plan runs only prompts the owner wrote.
      // The RPCs enforce this since 20261216020000; this refuses any older row too.
      if (schedule.created_by != null && schedule.created_by !== ownerId) { runs.push({ scheduleId: schedule.id, code: 'not_owner_created' }); continue }
      if (!capsOk(schedule)) { runs.push({ scheduleId: schedule.id, code: 'runtime_cap_exceeded' }); continue }
      if (typeof providerAvailable !== 'function' || !providerAvailable(schedule)) { runs.push({ scheduleId: schedule.id, code: 'provider_unavailable' }); continue }
      const terminalId = makeTerminalId()
      if (typeof terminalId !== 'string' || !SAFE_ID.test(terminalId)) { runs.push({ scheduleId: schedule.id, code: 'terminal_id_unavailable' }); continue }
      const definition = { ...(schedule.schedule_spec || {}), kind: schedule.schedule_kind || schedule.kind, timezone: schedule.timezone }
      const next = definition.kind === 'once' ? new Date('9999-12-31T23:59:00.000Z') : nextScheduledAt(definition, new Date(schedule.next_run_at))
      if (!next) { runs.push({ scheduleId: schedule.id, code: 'next_run_invalid' }); continue }
      // PostgREST serializes timestamptz values with a `+00:00` suffix. The
      // host admission ledger deliberately excludes `+` from durable IDs, so
      // using the raw database string silently denied every production run
      // before its fenced claim. Canonical ISO keeps the occurrence stable and
      // inside the shared SAFE_ID alphabet.
      const occurrenceKey = `${schedule.id}:${date(schedule.next_run_at).toISOString()}`
      const leaseSeconds = Math.min(1_860, Math.max(60, schedule.max_runtime_minutes * 60 + 60))
      const deadlineAt = date(now).getTime() + leaseSeconds * 1000
      let admission = null
      try { admission = await admitRun({ schedule, runId: occurrenceKey, terminalId, deadlineAt }) } catch { admission = null }
      if (!admission?.ok) { runs.push({ scheduleId: schedule.id, code: admission?.code || 'spawn_not_admitted' }); continue }
      let leaseTransferred = false
      try {
        const claimed = await rpc({ fetchImpl, supabaseUrl, headers, name: 'claim_due_code_schedule', body: {
          p_schedule_id: schedule.id, p_expected_revision: schedule.revision, p_bridge_id: bridgeId,
          p_bridge_fencing: bridgeFencing, p_occurrence_key: occurrenceKey, p_lease_seconds: leaseSeconds,
        } })
        if (!claimed?.ok || !claimed?.run) { runs.push({ scheduleId: schedule.id, code: claimed?.code || 'claim_failed' }); continue }
        const admitted = preflightScheduledRun({ schedule, occurrence: claimed.run, ownerId, bridgeId, bridgeFencing, providerAvailable, capsOk: true, now })
        if (!admitted.ok) { runs.push({ scheduleId: schedule.id, runId: claimed.run.id, code: admitted.code }); continue }
        const opened = await rpc({ fetchImpl, supabaseUrl, headers, name: 'open_code_scheduled_run', body: {
          p_run_id: claimed.run.id, p_bridge_id: bridgeId, p_bridge_fencing: bridgeFencing, p_terminal_id: terminalId, p_next_run_at: next.toISOString(),
        } })
        if (!opened?.ok) { runs.push({ scheduleId: schedule.id, runId: claimed.run.id, code: opened?.code || 'open_not_persisted' }); continue }
        const openedRun = opened.run || claimed.run
        let started = null
        try { started = await openTerminal({ schedule, run: openedRun, terminalId, admission: admission.lease }) }
        catch { started = null }
        const startedTerminalId = typeof started === 'string'
          ? started
          : started === true
            ? terminalId
            : started?.ok === true && typeof started.terminalId === 'string'
              ? started.terminalId
              : null
        if (startedTerminalId) {
          leaseTransferred = true
          runs.push({ scheduleId: schedule.id, runId: claimed.run.id, code: 'opened' })
          continue
        }
        const openFailureCode = started?.ok === false && typeof started.code === 'string' && /^terminal_[a-z0-9_]{1,100}$/.test(started.code)
          ? started.code
          : 'terminal_open_failed'
        const failed = await rpc({ fetchImpl, supabaseUrl, headers, name: 'finish_code_scheduled_run', body: {
          p_run_id: claimed.run.id, p_bridge_id: bridgeId, p_bridge_fencing: bridgeFencing,
          p_outcome: 'failed', p_outcome_code: openFailureCode, p_evidence_refs: [], p_decision_item_id: null,
        } })
        runs.push({ scheduleId: schedule.id, runId: claimed.run.id, code: failed?.ok ? openFailureCode : (failed?.code || 'open_failed_unrecorded') })
      } finally {
        if (!leaseTransferred) {
          try { await releaseRun(admission.lease) } catch { /* expiry remains the fail-closed release */ }
        }
      }
    }
    return Object.freeze({ ok: true, code: 'polled', runs: Object.freeze(runs) })
  } catch { return Object.freeze({ ok: false, code: 'runner_read_failed', runs: [] }) }
}

export async function finishScheduledRun ({ fetchImpl = globalThis.fetch, supabaseUrl, anonKey, token, roomCode, runId, bridgeId, bridgeFencing, result, evidenceRefs, canceled = false } = {}) {
  if (!supabaseUrl || !anonKey || !token || !roomCode || !runId || !bridgeId || !Number.isSafeInteger(bridgeFencing) || bridgeFencing < 1) return Object.freeze({ ok: false, code: 'outcome_unavailable' })
  const headers = { apikey: anonKey, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  try {
    const pendingControls = await rpc({ fetchImpl, supabaseUrl, headers, name: 'list_code_pair_controls', body: { p_session_code: String(roomCode).toUpperCase(), p_status: 'pending', p_limit: 100 } })
    const outcome = classifyRunOutcome({ result, evidenceRefs, pendingControls, runId, canceled })
    const written = await rpc({ fetchImpl, supabaseUrl, headers, name: 'finish_code_scheduled_run', body: {
      p_run_id: runId, p_outcome: outcome.outcome, p_outcome_code: outcome.code,
      p_bridge_id: bridgeId, p_bridge_fencing: bridgeFencing,
      p_evidence_refs: outcome.evidence || [], p_decision_item_id: outcome.controlItemId || null,
    } })
    return Object.freeze({ ok: Boolean(written?.ok), code: written?.code || 'outcome_write_failed', outcome })
  } catch { return Object.freeze({ ok: false, code: 'outcome_write_failed' }) }
}

export async function finishScheduledRunWithRetry (args = {}, { attempts = 3, delays = [100, 400], sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  const count = Math.max(1, Math.min(5, Number.isInteger(attempts) ? attempts : 3))
  let last = Object.freeze({ ok: false, code: 'outcome_write_failed' })
  for (let attempt = 0; attempt < count; attempt++) {
    last = await finishScheduledRun(args)
    if (last.ok) return last
    if (attempt + 1 < count) await sleep(Math.max(0, Math.min(5000, Number(delays[attempt] ?? delays.at(-1) ?? 0) || 0)))
  }
  return last
}

export { OUTCOMES }
