// Authenticated, room-scoped Automations control for ordinary Ensemble terminals.
// This module never executes a schedule. It only reads the bounded room projection
// and calls the same narrow mutation RPCs used by the product UI.

import { randomUUID } from 'node:crypto'
import { normalizeSchedule } from './scheduled-runs.mjs'

export const AUTOMATION_READ_MCP_TOOLS = Object.freeze(['list_automations', 'read_automation'])
export const AUTOMATION_MUTATION_MCP_TOOLS = Object.freeze([
  'create_automation', 'update_automation', 'pause_automation', 'resume_automation', 'delete_automation',
])
export const AUTOMATION_MCP_TOOLS = Object.freeze([
  ...AUTOMATION_READ_MCP_TOOLS,
  ...AUTOMATION_MUTATION_MCP_TOOLS,
])

const ROOM = /^[A-Z0-9][A-Z0-9_-]{1,63}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const IDEMPOTENCY = /^[A-Za-z0-9][A-Za-z0-9._:@-]{7,159}$/
const MAX_LIST = 50
const INTERVAL_MINUTES = new Set([15, 30, 60])
const SELECT_FIELDS = 'id,title,prompt,schedule_kind,schedule_spec,timezone,runtime,provider_id,model,max_runtime_minutes,next_run_at,enabled,revision,created_at,updated_at,created_by,deleted_at'
const SUMMARY_FIELDS = SELECT_FIELDS.replace('prompt,', '')

const messageFor = (code) => ({
  not_authenticated: 'The bridge account is not signed in.',
  invalid_room: 'This room is unavailable.',
  invalid_schedule_id: 'That automation id is invalid.',
  invalid_request: 'Check the automation details and try again.',
  automation_not_found: 'That automation is no longer available in this room.',
  title_mismatch: 'The confirmation title does not match that automation. Read it again before deleting it.',
  not_authorized: 'This account cannot change that automation.',
  stale_revision: 'The automation changed since it was read. Read it again before retrying.',
  active_schedule_limit: 'This room already has the maximum number of active automations.',
  schedule_deleted: 'That automation was already deleted.',
  schedule_exhausted: 'Choose a future occurrence before saving this automation.',
  next_run_required: 'Choose a future occurrence before resuming this automation.',
  unsafe_or_invalid_text: 'Remove credentials and host paths, and keep the name and instructions within their limits.',
  invalid_kind: 'Choose once, interval, daily, or weekly.',
  invalid_runtime: 'Choose Claude, Codex, or Hermes for this automation.',
  invalid_timezone: 'Choose a valid IANA timezone.',
  invalid_once_time: 'Choose a valid future time for this one-time automation.',
  invalid_interval: 'Intervals are limited to 15, 30, or 60 minutes.',
  invalid_local_time: 'Use a local time in HH:MM format.',
  invalid_weekday: 'Use a weekday from 0 (Sunday) through 6 (Saturday).',
  invalid_max_runtime: 'The runtime ceiling must be between 1 and 30 minutes.',
  invalid_provider: 'The provider id is invalid.',
  invalid_model: 'The model id is invalid.',
  invalid_schedule_spec: 'Choose a supported once, interval, daily, or weekly schedule.',
  idempotency_conflict: 'That create request key was already used for different work.',
  automations_unavailable: 'Automations are unavailable right now.',
}[code] || 'That Automations request was not accepted.')

const failure = (code) => Object.freeze({ ok: false, code, message: messageFor(code) })
const success = (code, value = {}) => Object.freeze({ ok: true, code, ...value })
const own = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key)
const choose = (patch, key, fallback) => own(patch, key) ? patch[key] : fallback

const publicRow = (row, { prompt = true } = {}) => {
  const schedule = row?.schedule_spec && typeof row.schedule_spec === 'object' ? row.schedule_spec : {}
  return {
    id: row.id,
    title: row.title,
    ...(prompt ? { prompt: row.prompt } : {}),
    kind: schedule.interval_minutes != null ? 'interval' : row.schedule_kind,
    schedule,
    timezone: row.timezone,
    runtime: row.runtime,
    providerId: row.provider_id || null,
    model: row.model || null,
    maxRuntimeMinutes: row.max_runtime_minutes,
    nextRunAt: row.next_run_at,
    enabled: row.enabled === true,
    revision: Number(row.revision) || 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

const rowInput = (row) => {
  const spec = row?.schedule_spec && typeof row.schedule_spec === 'object' ? row.schedule_spec : {}
  const kind = row?.schedule_kind === 'interval' ? 'daily' : row?.schedule_kind
  return {
    kind,
    title: row?.title,
    prompt: row?.prompt,
    runtime: row?.runtime,
    provider: row?.provider_id || null,
    model: row?.model || null,
    timezone: row?.timezone,
    maxRuntimeMinutes: Number(row?.max_runtime_minutes),
    ...(kind === 'once'
      ? { at: row?.next_run_at }
      : {
          time: spec.time,
          ...(kind === 'weekly' ? { weekday: Number(spec.weekday) } : {}),
          ...(spec.interval_minutes != null ? { intervalMinutes: Number(spec.interval_minutes) } : {}),
        }),
  }
}

const mergedInput = (row, patch = {}) => {
  const base = rowInput(row)
  const requestedKind = choose(patch, 'kind', base.kind)
  const kind = requestedKind === 'interval' ? 'daily' : requestedKind
  const kindChanged = own(patch, 'kind')
  const intervalMinutes = requestedKind === 'interval'
    ? patch.intervalMinutes
    : kindChanged
      ? undefined
      : choose(patch, 'intervalMinutes', base.intervalMinutes)
  return {
    kind,
    title: choose(patch, 'title', base.title),
    prompt: choose(patch, 'prompt', base.prompt),
    runtime: choose(patch, 'runtime', base.runtime),
    provider: choose(patch, 'providerId', base.provider),
    model: choose(patch, 'model', base.model),
    timezone: choose(patch, 'timezone', base.timezone),
    maxRuntimeMinutes: choose(patch, 'maxRuntimeMinutes', base.maxRuntimeMinutes),
    ...(kind === 'once'
      ? { at: choose(patch, 'at', base.kind === 'once' ? base.at : undefined) }
      : {
          time: requestedKind === 'interval' ? '00:00' : choose(patch, 'time', base.time),
          ...(kind === 'weekly' ? { weekday: choose(patch, 'weekday', base.weekday) } : {}),
          ...(intervalMinutes != null ? { intervalMinutes } : {}),
        }),
  }
}

const scheduleSpec = (value) => value.kind === 'once'
  ? {}
  : {
      time: value.time,
      ...(value.kind === 'weekly' ? { weekday: value.weekday } : {}),
      ...(value.interval_minutes ? { interval_minutes: value.interval_minutes } : {}),
    }

export function createBridgeAutomationsClient ({
  fetchImpl = fetch,
  supabaseUrl,
  anonKey,
  token,
  roomCode,
  now = () => new Date(),
} = {}) {
  const room = String(roomCode || '').trim().toUpperCase()
  const configured = typeof fetchImpl === 'function' && /^https:\/\//.test(String(supabaseUrl || '')) && anonKey && token
  const headers = () => ({
    apikey: anonKey,
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  })

  const request = async (path, init = {}) => {
    if (!configured) return failure('not_authenticated')
    if (!ROOM.test(room)) return failure('invalid_room')
    try {
      const response = await fetchImpl(`${String(supabaseUrl).replace(/\/$/, '')}${path}`, {
        ...init,
        headers: { ...headers(), ...(init.headers || {}) },
      })
      if (!response?.ok) return failure('automations_unavailable')
      const data = await response.json()
      return { ok: true, data }
    } catch {
      return failure('automations_unavailable')
    }
  }

  const rpc = async (name, body) => {
    const response = await request(`/rest/v1/rpc/${name}`, { method: 'POST', body: JSON.stringify(body) })
    if (!response.ok) return response
    const data = Array.isArray(response.data) ? response.data[0] : response.data
    if (!data?.ok) return failure(String(data?.code || 'automations_unavailable'))
    return data
  }

  const rows = async ({ scheduleId = null, includePrompt = true, limit = 20, offset = 0 } = {}) => {
    if (scheduleId && !UUID.test(scheduleId)) return failure('invalid_schedule_id')
    const boundedLimit = Math.min(MAX_LIST, Math.max(1, Number.isInteger(limit) ? limit : 20))
    const boundedOffset = Math.max(0, Number.isInteger(offset) ? offset : 0)
    const query = new URLSearchParams({
      select: includePrompt ? SELECT_FIELDS : SUMMARY_FIELDS,
      session_code: `eq.${room}`,
      deleted_at: 'is.null',
      order: 'created_at.desc',
      limit: String(scheduleId ? 1 : boundedLimit),
      ...(!scheduleId && boundedOffset ? { offset: String(boundedOffset) } : {}),
      ...(scheduleId ? { id: `eq.${scheduleId}` } : {}),
    })
    const response = await request(`/rest/v1/code_schedules?${query}`)
    if (!response.ok) return response
    if (!Array.isArray(response.data)) return failure('automations_unavailable')
    return success('listed', {
      automations: response.data.map((row) => publicRow(row, { prompt: includePrompt })),
      ...(!scheduleId && response.data.length === boundedLimit ? { nextOffset: boundedOffset + boundedLimit } : {}),
    })
  }

  const read = async (scheduleId) => {
    const result = await rows({ scheduleId, includePrompt: true })
    if (!result.ok || result.automations.length) return result
    return failure('automation_not_found')
  }

  const create = async (input = {}) => {
    if (input.kind === 'interval' && !INTERVAL_MINUTES.has(input.intervalMinutes)) return failure('invalid_interval')
    if (input.kind !== 'interval' && input.intervalMinutes != null) return failure('invalid_schedule_spec')
    const kind = input.kind === 'interval' ? 'daily' : input.kind
    const normalized = normalizeSchedule({
      ...input,
      kind,
      provider: input.providerId || null,
      ...(input.kind === 'interval' ? { time: '00:00', intervalMinutes: input.intervalMinutes } : {}),
    }, now())
    if (!normalized.ok) return failure(normalized.code)
    const idempotencyKey = input.idempotencyKey || `agent:${randomUUID()}`
    if (!IDEMPOTENCY.test(idempotencyKey)) return failure('invalid_request')
    const value = normalized.value
    const result = await rpc('create_code_schedule', {
      p_session_code: room,
      p_title: value.title,
      p_prompt: value.prompt,
      p_schedule_kind: value.kind,
      p_schedule_spec: scheduleSpec(value),
      p_timezone: value.timezone,
      p_runtime: value.runtime,
      p_provider_id: value.provider,
      p_model: value.model,
      p_max_runtime_minutes: value.maxRuntimeMinutes,
      p_next_run_at: normalized.nextRunAt,
      p_idempotency_key: idempotencyKey,
    })
    if (!result.ok) return result
    return success(result.code || 'created', { automation: publicRow(result.schedule) })
  }

  const update = async (scheduleId, patch = {}) => {
    if (patch.kind === 'interval' && !INTERVAL_MINUTES.has(patch.intervalMinutes)) return failure('invalid_interval')
    const current = await read(scheduleId)
    if (!current.ok) return current
    const row = current.automations[0]
    const targetIsInterval = patch.kind === 'interval' || (!own(patch, 'kind') && row.kind === 'interval')
    if (own(patch, 'intervalMinutes') && (!targetIsInterval || !INTERVAL_MINUTES.has(patch.intervalMinutes))) return failure('invalid_interval')
    const sourceRow = {
      id: row.id, title: row.title, prompt: row.prompt, schedule_kind: row.kind, schedule_spec: row.schedule,
      timezone: row.timezone, runtime: row.runtime, provider_id: row.providerId, model: row.model,
      max_runtime_minutes: row.maxRuntimeMinutes, next_run_at: row.nextRunAt, enabled: row.enabled, revision: row.revision,
    }
    const input = mergedInput(sourceRow, patch)
    const normalized = normalizeSchedule(input, now())
    if (!normalized.ok) return failure(normalized.code)
    const cadenceChanged = ['kind', 'timezone', 'at', 'time', 'weekday', 'intervalMinutes'].some((key) => own(patch, key))
    const currentNext = new Date(sourceRow.next_run_at)
    const nextRunAt = !cadenceChanged && !Number.isNaN(currentNext.getTime()) && currentNext > now()
      ? currentNext.toISOString()
      : normalized.nextRunAt
    const value = normalized.value
    const result = await rpc('update_code_schedule', {
      p_schedule_id: scheduleId,
      p_expected_revision: sourceRow.revision,
      p_title: value.title,
      p_prompt: value.prompt,
      p_schedule_kind: value.kind,
      p_schedule_spec: scheduleSpec(value),
      p_timezone: value.timezone,
      p_runtime: value.runtime,
      p_provider_id: value.provider,
      p_model: value.model,
      p_max_runtime_minutes: value.maxRuntimeMinutes,
      p_next_run_at: nextRunAt,
    })
    if (!result.ok) return result
    return success(result.code || 'updated', { automation: publicRow(result.schedule) })
  }

  const setEnabled = async (scheduleId, enabled) => {
    const current = await read(scheduleId)
    if (!current.ok) return current
    const automation = current.automations[0]
    let nextRunAt = null
    if (enabled) {
      const sourceRow = {
        title: automation.title, prompt: automation.prompt, schedule_kind: automation.kind, schedule_spec: automation.schedule,
        timezone: automation.timezone, runtime: automation.runtime, provider_id: automation.providerId, model: automation.model,
        max_runtime_minutes: automation.maxRuntimeMinutes, next_run_at: automation.nextRunAt,
      }
      const normalized = normalizeSchedule(rowInput(sourceRow), now())
      if (!normalized.ok) return failure(normalized.code)
      nextRunAt = normalized.nextRunAt
    }
    const result = await rpc('set_code_schedule_enabled', {
      p_schedule_id: scheduleId,
      p_enabled: enabled === true,
      p_next_run_at: nextRunAt,
    })
    if (!result.ok) return result
    return success(result.code || 'updated', { automation: publicRow(result.schedule) })
  }

  const remove = async (scheduleId, confirmTitle) => {
    const current = await read(scheduleId)
    if (!current.ok) return current
    if (String(confirmTitle || '').trim() !== current.automations[0].title) return failure('title_mismatch')
    const result = await rpc('delete_code_schedule', { p_schedule_id: scheduleId })
    if (!result.ok) return result
    return success(result.code || 'deleted', {
      deleted: { id: result.schedule?.id || scheduleId, title: result.schedule?.title || null },
    })
  }

  return Object.freeze({
    list: (options) => rows({ ...options, includePrompt: false }),
    read,
    create,
    update,
    pause: (scheduleId) => setEnabled(scheduleId, false),
    resume: (scheduleId) => setEnabled(scheduleId, true),
    delete: remove,
  })
}
