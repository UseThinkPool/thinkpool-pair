/* bridge-identity.mjs — a stable per-machine bridge id (cross-bridge P2).
   Spec: docs/specs/2026-08-24-cross-bridge-seamless-sessions.md §2 Phase B.

   The supervisor used to mint a fresh random BRIDGE_ID every process start — fine
   when the id only distinguished restarts, wrong once bridges become first-class
   entities (bridges table rows, room leases, rotation-lease holders): a restart
   must keep the machine's identity or its lease/claim rows orphan on every boot.

   Identity = ~/.thinkpool-pair/bridge-id, created once per machine. Never rotates
   automatically; deleting the file re-enrolls the machine as a new bridge. */

import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Atomic create: wx temp + rename, same discipline as auth-store/session-store.
export function loadOrCreateBridgeId(root) {
  const dir = root || process.env.TP_PAIR_ROOT || path.join(os.homedir(), '.thinkpool-pair')
  const file = path.join(dir, 'bridge-id')
  try {
    const existing = fs.readFileSync(file, 'utf8').trim()
    if (ID_RE.test(existing)) return existing
  } catch { /* absent or unreadable — (re)create below */ }
  const id = randomUUID()
  try {
    fs.mkdirSync(dir, { recursive: true })
    const tmp = `${file}.tmp-${process.pid}`
    fs.writeFileSync(tmp, id, { flag: 'wx' })
    fs.renameSync(tmp, file)
  } catch (e) {
    // Lost a create race (two early processes) or the fs refuses: adopt whatever
    // landed on disk so both processes still share ONE machine identity.
    try { const won = fs.readFileSync(file, 'utf8').trim(); if (ID_RE.test(won)) return won } catch { /* fall through */ }
    if (!fs.existsSync(file)) throw e
  }
  return id
}

// Human label for the bridges table / room host chip: machine name, de-slugged.
export function bridgeLabel(hostname = os.hostname()) {
  return String(hostname || 'bridge').split('.')[0].replace(/[^a-zA-Z0-9-_]+/g, '-')
}
