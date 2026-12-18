/* Durable cross-session transcript fallback.
   `read_session` normally asks the target room's live bridge for its in-memory
   terminal registry. When a paired partner's host is offline, the account
   supervisor can still read the bounded transcript snapshots that room members
   persist in Supabase. The caller MUST prove pair authorization first; this
   module adds no authority and relies on the caller's authenticated RLS client. */

import {
  PEEK,
  cleanPtyTail,
  digestLogEvent,
  formatLaneAge,
  resolveSibling,
  siblingRef,
} from './cross-terminal.mjs'

const CLOUD_TERMINAL_CAP = 100

const queryData = (result, label) => {
  if (result?.error) throw new Error(`${label}: ${result.error.message || result.error}`)
  return result?.data
}

const eventTime = (value) => {
  const n = typeof value === 'number' ? value : Date.parse(String(value || ''))
  return Number.isFinite(n) && n > 0 ? n : null
}

const terminalLabel = (terminal) => `${terminal.ref}${terminal.name ? ` · "${terminal.name}"` : ''}`

export const cloudTerminalRoster = (rows, now = Date.now()) => (Array.isArray(rows) ? rows : [])
  .filter((row) => row?.id)
  .map((row) => {
    const kind = row.kind === 'pty' ? 'shell' : 'agent'
    const lastActionAt = eventTime(row.last_active_at)
    return {
      id: String(row.id),
      ref: siblingRef(row.id),
      name: String(row.name || ''),
      kind,
      cmd: String(row.agent || (kind === 'shell' ? 'shell' : row.kind === 'think' ? 'think' : 'agent')),
      lastActionAt,
      lastActionAgeMs: lastActionAt == null ? null : Math.max(0, now - lastActionAt),
      sortOrder: Number.isFinite(Number(row.sort_order)) ? Number(row.sort_order) : Number.MAX_SAFE_INTEGER,
    }
  })
  .sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id))

export const formatCloudTerminalRoster = ({ room, terminals, now = Date.now() } = {}) => {
  const list = cloudTerminalRoster(terminals, now)
  if (!list.length) {
    return `Room ${room} is paired with you, but its host bridge is offline and no durable terminal rows are available in the cloud.`
  }
  const rows = list.map((terminal) => (
    `- ${terminalLabel(terminal)} · ${terminal.kind} · ${terminal.cmd} · bridge offline · ${formatLaneAge(terminal.lastActionAgeMs)}`
  ))
  return `Cloud fallback for room ${room} · partner bridge offline (snapshots may lag the host-local event log).\n`
    + `Durable terminals (call read_session again with a ref or name to read one):\n${rows.join('\n')}`
}

export const formatCloudAgentTranscript = ({
  room,
  terminal,
  snapshot,
  lines,
  now = Date.now(),
} = {}) => {
  const n = Math.min(PEEK.maxLines, Math.max(1, Number(lines) || PEEK.defaultLines))
  const payload = snapshot?.payload
  const valid = payload?.__txsnap === true
    && String(payload.term || '') === terminal.id
    && Array.isArray(payload.events)
  const savedAt = valid ? eventTime(payload.ts) || eventTime(snapshot?.created_at) : null
  const body = valid
    ? payload.events.map((event) => digestLogEvent(event, PEEK.lineCap)).filter(Boolean).slice(-n).join('\n')
    : ''
  const saved = savedAt == null ? 'unknown snapshot time' : `snapshot saved ${formatLaneAge(Math.max(0, now - savedAt))}`
  return `Cloud fallback for room ${room} · partner bridge offline · ${saved} (may lag the host-local event log).\n`
    + `Terminal ${terminalLabel(terminal)} (${terminal.kind} · ${terminal.cmd}) — last ${n} readable lines:\n`
    + (body || '(no durable structured transcript snapshot is available)')
}

export const formatCloudShellTranscript = ({ room, terminal, rows, lines, archived = false } = {}) => {
  const n = Math.min(PEEK.maxLines, Math.max(1, Number(lines) || PEEK.defaultLines))
  const ordered = (Array.isArray(rows) ? rows : []).slice().sort((a, b) => Number(a.seq) - Number(b.seq))
  const body = cleanPtyTail(ordered.map((row) => row?.line || '').join('\n'), n).join('\n')
  return `Cloud fallback for room ${room} · partner bridge offline${archived ? ' · archived scrollback' : ''} (may lag the host-local event log).\n`
    + `Terminal ${terminalLabel(terminal)} (${terminal.kind} · ${terminal.cmd}) — last ${n} readable lines:\n`
    + (body || '(no durable shell transcript is available)')
}

export async function readCloudSessionTranscript({
  sb,
  targetRoom,
  terminal,
  lines,
  now = Date.now(),
} = {}) {
  if (!sb?.from) throw new Error('cloud transcript client is unavailable')
  const room = String(targetRoom || '').toUpperCase().trim()
  if (!room) throw new Error('cloud transcript room is missing')
  const n = Math.min(PEEK.maxLines, Math.max(1, Number(lines) || PEEK.defaultLines))

  const terminalResult = await sb.from('code_terminals')
    .select('id,name,agent,kind,last_active_at,sort_order')
    .eq('session_code', room)
    .order('sort_order', { ascending: true })
    .order('id', { ascending: true })
    .limit(CLOUD_TERMINAL_CAP)
  const terminalRows = queryData(terminalResult, 'durable terminal roster') || []
  if (!terminal) return formatCloudTerminalRoster({ room, terminals: terminalRows, now })

  const terminals = cloudTerminalRoster(terminalRows, now)
  const hit = resolveSibling(terminals, terminal)
  if (!hit) {
    return `${formatCloudTerminalRoster({ room, terminals: terminalRows, now })}\n`
      + `No durable terminal matches "${terminal}". Use a name or stable ref from the roster above.`
  }

  if (hit.kind === 'agent') {
    const snapshotResult = await sb.from('code_messages')
      .select('payload,created_at')
      .eq('session_code', room)
      .eq('id', `tx:${hit.id}`)
      .maybeSingle()
    const snapshot = queryData(snapshotResult, 'durable structured transcript')
    return formatCloudAgentTranscript({ room, terminal: hit, snapshot, lines: n, now })
  }

  const lineResult = await sb.from('code_terminal_lines')
    .select('seq,line')
    .eq('terminal_id', hit.id)
    .order('seq', { ascending: false })
    .limit(n)
  const currentRows = queryData(lineResult, 'durable shell transcript') || []
  if (currentRows.length) return formatCloudShellTranscript({ room, terminal: hit, rows: currentRows, lines: n })

  const archiveResult = await sb.from('code_terminal_lines_archive')
    .select('seq,line')
    .eq('session_code', room)
    .eq('terminal_id', hit.id)
    .order('seq', { ascending: false })
    .limit(n)
  const archivedRows = queryData(archiveResult, 'archived shell transcript') || []
  return formatCloudShellTranscript({ room, terminal: hit, rows: archivedRows, lines: n, archived: archivedRows.length > 0 })
}
