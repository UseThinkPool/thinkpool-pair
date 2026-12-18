/* ─────────────────────────────────────────────────────────────
   test-singleton-lock.mjs — contract checks for the account-bridge
   single-instance lock (account.mjs). Run: node bridge/test-singleton-lock.mjs

   Guards the invariant that prevented the 2026-06-17 auth.json clobber:
   two account supervisors must NOT both run for one machine/login.
     L1  fresh lock acquires
     L2  a lock held by a LIVE foreign process is refused
     L3  a STALE lock (dead holder) is taken over
     L4  release removes our lock, but NEVER a foreign-held one
     L5  fs failure / no lock dir fails CLOSED (never permits a duplicate bridge)
   ───────────────────────────────────────────────────────────── */
import { acquireSingleton, releaseSingleton, acquireMachineLock, releaseMachineLock, shouldHoldMachineLock } from './account.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let failures = 0
const ok = (cond, label) => { console.log(`${cond ? '✓' : '✗'} ${label}`); if (!cond) failures++ }
const tmp = () => path.join(os.tmpdir(), `tp-lock-test-${process.pid}-${Math.random().toString(36).slice(2)}.lock`)

// L1: fresh acquire
{ const L = tmp()
  ok(acquireSingleton(L) === true, 'L1 fresh lock acquires')
  ok(parseInt(fs.readFileSync(L, 'utf8'), 10) === process.pid, 'L1 lock records our pid')
  fs.rmSync(L, { force: true }) }

// L2: live foreign holder → refuse. pid 1 (init/launchd) always exists.
{ const L = tmp(); fs.writeFileSync(L, '1')
  ok(acquireSingleton(L) === false, 'L2 live foreign holder is refused')
  ok(fs.readFileSync(L, 'utf8').trim() === '1', 'L2 foreign lock left intact')
  fs.rmSync(L, { force: true }) }

// L3: stale holder (dead pid) → take over
{ const L = tmp(); fs.writeFileSync(L, '2147483646')   // PID_MAX-ish, not running
  ok(acquireSingleton(L) === true, 'L3 stale lock taken over')
  ok(parseInt(fs.readFileSync(L, 'utf8'), 10) === process.pid, 'L3 lock now ours')
  fs.rmSync(L, { force: true }) }

// L4: release only our own lock
{ const L = tmp(); acquireSingleton(L)
  releaseSingleton(L)
  ok(!fs.existsSync(L), 'L4 release removes our lock')
  fs.writeFileSync(L, '1')                              // foreign
  releaseSingleton(L)
  ok(fs.existsSync(L), 'L4 release leaves a foreign lock intact')
  fs.rmSync(L, { force: true }) }

// L5: unmanageable lock path (parent is a file, not a dir) → fail CLOSED
{ const base = tmp(); fs.writeFileSync(base, 'x')       // a file…
  const L = path.join(base, 'account.lock')             // …used as a dir → mkdir/open fail
  ok(acquireSingleton(L) === false, 'L5 unmanageable lock fails closed (never permits a duplicate)')
  fs.rmSync(base, { force: true }) }

// L6: machine-lock generalization (2026-06-25) — standalone room mode shares the
// account lock; an account-spawned room child skips it (parent holds it).
{ const L = tmp()
  ok(acquireMachineLock(L) === true, 'L6 machine lock acquires (standalone bridge)')
  ok(parseInt(fs.readFileSync(L, 'utf8'), 10) === process.pid, 'L6 machine lock records our pid')
  releaseMachineLock(L)
  ok(!fs.existsSync(L), 'L6 machine lock releases')
  ok(shouldHoldMachineLock({}) === true, 'L6 standalone bridge must hold the lock')
  ok(shouldHoldMachineLock({ THINKPOOL_PAIR_ACCOUNT_CHILD: '1' }) === false, 'L6 account child skips the lock') }

console.log(failures ? `\nVIOLATED — ${failures} check(s) failed` : '\nHELD — single-instance lock intact')
process.exit(failures ? 1 : 0)
