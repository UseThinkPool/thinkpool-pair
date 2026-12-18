import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { clearSupervisorReady, readSupervisorReady, supervisorPresenceEchoed, supervisorReadyMatches, writeSupervisorReady } from './supervisor-ready.mjs'

let failures = 0
const ok = (condition, label) => { console.log(`${condition ? '✓' : '✗'} ${label}`); if (!condition) failures++ }
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-supervisor-ready-'))
const file = path.join(root, 'account-ready.json')

ok(writeSupervisorReady({ pid: 123, version: '9.8.7', bridgeId: 'boot-a', readyAt: 456 }, file),
  'R1 readiness receipt is written atomically')
const receipt = readSupervisorReady(file)
ok(supervisorReadyMatches(receipt, { pid: '123', version: '9.8.7' }, '9.8.7'),
  'R2 receipt matches the exact service PID and runtime')
ok(!supervisorReadyMatches(receipt, { pid: '124', version: '9.8.7' }, '9.8.7') &&
   !supervisorReadyMatches(receipt, { pid: '123', version: '9.8.8' }, '9.8.8') &&
   !supervisorReadyMatches(receipt, { pid: '123', version: '9.8.7' }, '9.8.7', { notBefore: 457 }),
  'R3 stale PID, version, or pre-attempt receipt can never confirm a new supervisor')
ok(!clearSupervisorReady({ pid: 999, file }) && fs.existsSync(file),
  'R4 shutdown cannot clear another supervisor receipt')
ok(clearSupervisorReady({ pid: 123, file }) && !fs.existsSync(file),
  'R5 owner clears its readiness receipt')
ok(supervisorPresenceEchoed({ mac: [{ bridgeId: 'boot-old', version: '9.8.7' }, { bridgeId: 'boot-a', version: '9.8.7' }] }, 'mac', 'boot-a', '9.8.7'),
  'R6 readiness accepts the exact supervisor self-echo')
ok(!supervisorPresenceEchoed({ mac: [{ bridgeId: 'boot-old', version: '9.8.7' }] }, 'mac', 'boot-a', '9.8.7') &&
   !supervisorPresenceEchoed({ mac: [{ bridgeId: 'boot-a', version: '9.8.6' }] }, 'mac', 'boot-a', '9.8.7'),
  'R7 stale hostname presence or another runtime cannot certify this supervisor')

fs.rmSync(root, { recursive: true, force: true })
console.log(failures ? `\nVIOLATED — ${failures} check(s) failed` : '\nHELD — supervisor readiness receipt is process-bound')
process.exit(failures ? 1 : 0)
