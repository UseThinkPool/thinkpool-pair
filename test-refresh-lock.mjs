/* ─────────────────────────────────────────────────────────────
   test-refresh-lock.mjs — cross-process refresh serialization (F3).
   Run: node bridge/test-refresh-lock.mjs

   Guards the 2026-07-{07,08} storm class: two account bridges refreshing ONE
   refresh token outside Supabase's reuse window revokes the whole token family,
   and every future refresh then fails until a fresh login. The fix serializes the
   network refresh with ~/.thinkpool-pair/refresh.lock and ADOPTS a sibling's rotated
   token off disk instead of racing a second rotation.

     LK1  fresh lock acquires + records our pid
     LK2  a fresh (<30s) foreign lock is refused
     LK3  a stale (>30s) lock is taken over
     LK4  release removes the lock
     LK5  an unmanageable lock path defers refresh (no unsafe rotation)
     RS1  a sibling's disk rotation is ADOPTED — no second refreshSession
     RS2  two writers → ONE rotation: the loser waits + adopts the winner's token
     RS3  alone → a real rotation happens, lock released after

   Cross-bridge P1 (docs/specs/2026-08-24-cross-bridge-seamless-sessions.md, I2):
   the file lock can't see another Mac. rotation-lock.mjs adds a Supabase-side TTL
   lease held AROUND the rotation. The XL cases simulate two bridges sharing ONE
   auth.json (synced TP_PAIR_ROOT) through an in-memory lease table:

     XL1  the cross lease is taken BEFORE the network rotation and released after
     XL2  TWO bridges, one shared token → exactly ONE rotation total; the loser
          waits + adopts — a rotation by A never locks out B beyond one cycle (I2)
     XL3  a cross-lease transport failure fails OPEN — rotation proceeds file-locked

   NEVER touches the real ~/.thinkpool-pair — HOME is a fresh temp dir set BEFORE the
   dynamic import, so the lock + auth.json land under it (feedback_no_clobber_real_creds).
   ───────────────────────────────────────────────────────────── */
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-refresh-lock-'))
process.env.HOME = TMP
process.env.USERPROFILE = TMP

const { acquireRefreshLock, createStartupAnchor, releaseRefreshLock, refreshAccountSession } = await import('./account.mjs')
const { loadAuth, saveAuth } = await import('./auth-store.mjs')

const LOCK = path.join(TMP, '.thinkpool-pair', 'refresh.lock')
let failures = 0
const ok = (cond, label) => { console.log(`${cond ? '✓' : '✗'} ${label}`); if (!cond) failures++ }
const mkSession = (refresh_token, access_token = 'acc', from = null) => ({
  access_token, refresh_token, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { email: 'x@y.z' }, _from: from,
})

// Startup has no socket/tick yet, so its anchor must stay referenced until the real
// supervisor interval exists, then clear exactly once.
{
  let callback = null
  let cleared = 0
  const token = {}
  const release = createStartupAnchor({
    set: (fn) => { callback = fn; return token },
    clear: (seen) => { if (seen === token) cleared++ },
  })
  ok(typeof callback === 'function' && cleared === 0, 'ST1 bootstrap installs a referenced lifetime anchor')
  release(); release()
  ok(cleared === 1, 'ST2 bootstrap releases its lifetime anchor exactly once')
}

// A fake supabase client that COUNTS which auth path was taken. refreshSession = a real
// rotation (bad if it races a sibling); setSession = adopting an existing valid token.
function fakeSb() {
  const calls = { refresh: 0, setSession: 0 }
  return {
    _calls: calls,
    auth: {
      refreshSession: async ({ refresh_token }) => { calls.refresh++; return { data: { session: mkSession(`rot-${calls.refresh}`, `acc-${calls.refresh}`, refresh_token) }, error: null } },
      setSession: async ({ access_token, refresh_token }) => { calls.setSession++; return { data: { session: mkSession(refresh_token, access_token, 'adopted') }, error: null } },
    },
  }
}

// ── LK: lock primitive ──
{ releaseRefreshLock(LOCK)
  ok(acquireRefreshLock(LOCK) === true, 'LK1 fresh lock acquires')
  ok(JSON.parse(fs.readFileSync(LOCK, 'utf8')).pid === process.pid, 'LK1 lock records our pid')
  ok(acquireRefreshLock(LOCK) === false, 'LK2 a fresh foreign lock is refused')
  releaseRefreshLock(LOCK)
  ok(!fs.existsSync(LOCK), 'LK4 release removes the lock') }

{ // LK3 stale takeover — write a lock aged 40s
  fs.mkdirSync(path.dirname(LOCK), { recursive: true })
  fs.writeFileSync(LOCK, JSON.stringify({ pid: 999999, at: Date.now() - 40_000 }))
  ok(acquireRefreshLock(LOCK) === true, 'LK3 stale (>30s) lock taken over')
  ok(JSON.parse(fs.readFileSync(LOCK, 'utf8')).pid === process.pid, 'LK3 lock now ours')
  releaseRefreshLock(LOCK) }

{ // LK5 fail-closed — parent is a file, not a dir
  const base = path.join(TMP, 'notadir'); fs.writeFileSync(base, 'x')
  ok(acquireRefreshLock(path.join(base, 'refresh.lock')) === false, 'LK5 unmanageable lock defers refresh')
  fs.rmSync(base, { force: true }) }

// ── RS1: adopt a sibling's disk rotation, do NOT refresh again ──
{ releaseRefreshLock(LOCK)
  saveAuth(mkSession('sibling-rotated', 'sibling-acc'))   // disk now holds the sibling's fresh pair
  const sb = fakeSb()
  const r = await refreshAccountSession(sb, 'my-stale-token')   // we still hold the pre-rotation token
  ok(r?.adopted === true, 'RS1 sibling rotation is adopted')
  ok(sb._calls.refresh === 0, 'RS1 no second refreshSession (family-revoke avoided)')
  ok(sb._calls.setSession === 1, 'RS1 adopted via setSession')
  ok(r?.session?.refresh_token === 'sibling-rotated', 'RS1 returned the sibling token') }

// ── RS2: two writers, one rotation. We pre-hold the lock as "writer A", then in the
//        background finish A's rotation (write disk + release). refreshAccountSession must
//        NOT rotate — it waits and adopts A's result. ──
{ saveAuth(mkSession('shared-token', 'shared-acc'))
  ok(acquireRefreshLock(LOCK) === true, 'RS2 writer-A holds the lock')
  const sb = fakeSb()
  // account.mjs's sleep() is unref'd (correct in prod, where the socket/intervals hold the
  // loop open); in this bare test nothing else keeps it alive, so add a ref'd keepalive for
  // the duration of the wait/adopt dance. Writer A finishes at 300ms (rotate disk + release).
  const keepAlive = setInterval(() => {}, 50)
  setTimeout(() => { saveAuth(mkSession('rotated-by-A', 'acc-A')); releaseRefreshLock(LOCK) }, 300)
  const r = await refreshAccountSession(sb, 'shared-token')
  clearInterval(keepAlive)
  ok(sb._calls.refresh === 0, 'RS2 the loser did NOT fire a competing rotation')
  ok(r?.adopted === true && r?.session?.refresh_token === 'rotated-by-A', 'RS2 loser adopts the winner\'s token') }

// ── RS3: alone → a genuine rotation, lock released afterwards ──
{ releaseRefreshLock(LOCK)
  saveAuth(mkSession('solo-token', 'solo-acc'))
  const sb = fakeSb()
  const r = await refreshAccountSession(sb, 'solo-token')
  ok(sb._calls.refresh === 1, 'RS3 alone → exactly one rotation')
  ok(r?.adopted === false, 'RS3 not an adoption')
  ok(loadAuth()?.refresh_token === 'rot-1', 'RS3 rotated token persisted to disk')
  ok(!fs.existsSync(LOCK), 'RS3 refresh lock released after a successful rotation') }

// ── XL: cross-machine rotation lease (I2, cross-bridge P1) ──
// An in-memory stand-in for the code_token_rotation_locks row: one holder per
// "account", TTL-free here because the fake rotation finishes synchronously.
function sharedLeaseTable() {
  let holder = null
  const ops = { acquire: 0, release: 0 }
  return {
    _ops: ops,
    lockFor(id) {
      return {
        acquire: async () => { ops.acquire++; return holder === null || holder === id ? (holder = id, true) : false },
        release: async () => { ops.release++; if (holder === id) holder = null },
      }
    },
    holder: () => holder,
  }
}

// XL1: solo rotation with a cross lease — lease held across the refresh, released after.
{ releaseRefreshLock(LOCK)
  saveAuth(mkSession('xl-token', 'xl-acc'))
  const lease = sharedLeaseTable()
  const seen = []
  const lock = lease.lockFor('bridge-A')
  const wrapped = { acquire: async () => { const r = await lock.acquire(); seen.push(['acquire', r]); return r }, release: async () => { seen.push(['release']); return lock.release() } }
  const sb = fakeSb()
  const r = await refreshAccountSession(sb, 'xl-token', { crossLock: wrapped })
  ok(sb._calls.refresh === 1 && r?.session?.refresh_token === 'rot-1', 'XL1 rotation happened under the cross lease')
  ok(seen[0][0] === 'acquire' && seen[0][1] === true, 'XL1 cross lease acquired BEFORE the rotation')
  ok(seen[seen.length - 1][0] === 'release' && lease.holder() === null, 'XL1 cross lease released after the rotation')
  ok(!fs.existsSync(LOCK), 'XL1 file lock also released') }

// XL2: two bridges, ONE shared auth.json, both rotating at once → exactly ONE
// refreshSession across both; the loser adopts the winner's token (I2).
{ releaseRefreshLock(LOCK)
  saveAuth(mkSession('shared-2b', 'shared-acc'))
  const lease = sharedLeaseTable()
  const sbs = [fakeSb(), fakeSb()]
  const sharedFile = { rt: 'shared-2b' }
  // Both "machines" read/write the SAME auth.json (a synced TP_PAIR_ROOT). Interleave
  // them: A starts first and holds the cross lease for 300ms; B starts immediately.
  const load = () => mkSession(sharedFile.rt, 'shared-acc')
  const saverFor = (who) => (session) => { sharedFile.rt = session.refresh_token }
  const waitMs = (ms) => new Promise((res) => setTimeout(res, ms))
  let aReleased = false
  const lockA = lease.lockFor('bridge-A')
  const lockB = lease.lockFor('bridge-B')
  const a = (async () => {
    const held = await lockA.acquire()
    if (!held) return { blocked: true }
    // A is "mid-rotation" — file-lock-free zone is simulated by writing the rotated
    // token + releasing the lease at 300ms, exactly like RS2's writer.
    setTimeout(async () => { saverFor('A')(mkSession(`rot-by-A`)); aReleased = true; await lockA.release() }, 300)
    return { held: true }
  })()
  await a
  const keepAlive = setInterval(() => {}, 50)
  const bPromise = (async () => {
    // B runs the REAL refreshAccountSession with a load() that sees A's eventual write.
    const r = await refreshAccountSession(sbs[1], 'shared-2b', {
      load,
      save: saverFor('B'),
      acquire: () => true,          // separate machine → its OWN file lock is free
      release: () => {},
      wait: waitMs,
      crossLock: lockB,
    })
    return r
  })()
  const rb = await bPromise
  clearInterval(keepAlive)
  ok(sbs[1]._calls.refresh === 0, 'XL2 bridge-B never fired a competing rotation (lease blocked → adopt)')
  ok(rb?.adopted === true && rb?.session?.refresh_token === 'rot-by-A', 'XL2 bridge-B adopted A\'s rotated token')
  ok(lease.holder() === null, 'XL2 lease table clean after both bridges settled') }

// XL3: the cross lease transport dies (RPC error) → fail OPEN, rotation still runs.
{ releaseRefreshLock(LOCK)
  saveAuth(mkSession('xl3-token', 'xl3-acc'))
  const broken = { acquire: async () => { throw new Error('rpc down') }, release: async () => { throw new Error('rpc down') } }
  const sb = fakeSb()
  const r = await refreshAccountSession(sb, 'xl3-token', { crossLock: broken })
  ok(sb._calls.refresh === 1 && r?.session?.refresh_token === 'rot-1', 'XL3 cross-lease failure failed OPEN — rotation proceeded')
  ok(!fs.existsSync(LOCK), 'XL3 file lock released despite broken cross lease') }

try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* noop */ }
console.log(failures ? `\nVIOLATED — ${failures} check(s) failed` : '\nHELD — refresh serialization intact')
process.exit(failures ? 1 : 0)
