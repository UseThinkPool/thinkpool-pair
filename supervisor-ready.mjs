import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const ACCOUNT_READY_FILE = path.join(os.homedir(), '.thinkpool-pair', 'account-ready.json')

export function readSupervisorReady(file = ACCOUNT_READY_FILE, { fsMod = fs } = {}) {
  try {
    const value = JSON.parse(fsMod.readFileSync(file, 'utf8'))
    if (!value || typeof value !== 'object') return null
    return value
  } catch { return null }
}

export function supervisorReadyMatches(receipt, live, version, { notBefore = 0 } = {}) {
  return !!receipt && !!live?.pid &&
    String(receipt.pid) === String(live.pid) &&
    receipt.version === version &&
    typeof receipt.bridgeId === 'string' && receipt.bridgeId.length > 0 &&
    Number.isFinite(receipt.readyAt) && receipt.readyAt >= notBefore
}

// Supabase presence is keyed by hostname, so the key can outlive a crashed
// process briefly. Require the unique process bridgeId inside the echoed metas;
// hostname existence alone can certify the previous supervisor's stale presence.
export function supervisorPresenceEchoed(state, machine, bridgeId, version) {
  if (!state || typeof state !== 'object' || typeof machine !== 'string' || !machine || typeof bridgeId !== 'string' || !bridgeId) return false
  const metas = Array.isArray(state[machine]) ? state[machine] : []
  return metas.some((meta) => meta?.bridgeId === bridgeId && meta?.version === version)
}

export function writeSupervisorReady({ pid = process.pid, version, bridgeId, readyAt = Date.now() }, file = ACCOUNT_READY_FILE, { fsMod = fs } = {}) {
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 0 || typeof version !== 'string' || !version || typeof bridgeId !== 'string' || !bridgeId) return false
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`
  try {
    fsMod.mkdirSync(path.dirname(file), { recursive: true })
    fsMod.writeFileSync(tmp, `${JSON.stringify({ pid: Number(pid), version, bridgeId, readyAt })}\n`, { mode: 0o600 })
    fsMod.renameSync(tmp, file)
    return true
  } catch {
    try { fsMod.rmSync(tmp, { force: true }) } catch { /* noop */ }
    return false
  }
}

// Remove an owned receipt on shutdown. With no pid, clear stale startup evidence
// after this process has acquired the singleton lock and therefore owns account mode.
export function clearSupervisorReady({ pid = null, file = ACCOUNT_READY_FILE, fsMod = fs } = {}) {
  try {
    if (pid !== null) {
      const receipt = readSupervisorReady(file, { fsMod })
      if (!receipt || String(receipt.pid) !== String(pid)) return false
    }
    fsMod.rmSync(file, { force: true })
    return true
  } catch { return false }
}
