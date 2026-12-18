/* Host-wide live-lane capacity.

   The account supervisor is the one authority for every room bridge child on a
   machine. Standalone room bridges use the same pure authority locally; the
   machine lock guarantees that only one standalone bridge can be live.

   A lease represents one resident native agent runtime or PTY. A structured
   terminal tab can exist durably while its runtime is deferred; that record is
   not host load and must not consume this ceiling. Worker-plan allowances stay
   separate: this module owns only the host safety ceiling. */

import { SPAWN } from './cross-terminal.mjs'

const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$/

export const hostLaneLimit = (env = process.env) => {
  const configured = Number.parseInt(env?.TP_HOST_LIVE_LANES, 10)
  if (!Number.isSafeInteger(configured)) return SPAWN.machineMax
  return Math.max(1, Math.min(SPAWN.machineMax, configured))
}

export class HostCapacityAuthority {
  constructor ({ limit = hostLaneLimit() } = {}) {
    this.limit = Math.max(1, Math.min(SPAWN.machineMax, Number(limit) || SPAWN.machineMax))
    this.leases = new Map()
  }

  acquire ({ room, terminalId } = {}) {
    if (typeof room !== 'string' || !SAFE_KEY.test(room) ||
        typeof terminalId !== 'string' || !SAFE_KEY.test(terminalId)) {
      return Object.freeze({ ok: false, code: 'invalid_capacity_request' })
    }
    const key = `${room}:${terminalId}`
    if (this.leases.has(key)) {
      return Object.freeze({ ok: true, code: 'already_admitted', active: this.leases.size, limit: this.limit })
    }
    if (this.leases.size >= this.limit) {
      return Object.freeze({
        ok: false,
        code: 'host_capacity',
        active: this.leases.size,
        limit: this.limit,
        reason: `This bridge machine already has ${this.limit} live agent runtimes. Close a running lane or leave the task queued; Dispatch resumes when capacity returns.`,
      })
    }
    this.leases.set(key, Object.freeze({ room, terminalId }))
    return Object.freeze({ ok: true, code: 'admitted', active: this.leases.size, limit: this.limit })
  }

  release ({ room, terminalId } = {}) {
    if (typeof room !== 'string' || typeof terminalId !== 'string') return false
    return this.leases.delete(`${room}:${terminalId}`)
  }

  releaseRoom (room) {
    let released = 0
    for (const [key, lease] of this.leases) {
      if (lease.room !== room) continue
      this.leases.delete(key)
      released++
    }
    return released
  }

  snapshot () {
    return Object.freeze({
      active: this.leases.size,
      limit: this.limit,
      available: this.leases.size < this.limit,
    })
  }
}
