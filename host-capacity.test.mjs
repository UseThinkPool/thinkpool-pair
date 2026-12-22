import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { HostCapacityAuthority, hostLaneLimit } from './host-capacity.mjs'

test('host capacity counts parent and worker lanes across rooms in one pool', () => {
  const authority = new HostCapacityAuthority({ limit: 3 })
  assert.equal(authority.acquire({ room: 'ROOMA', terminalId: 'parent-a' }).ok, true)
  assert.equal(authority.acquire({ room: 'ROOMA', terminalId: 'worker-a' }).ok, true)
  assert.equal(authority.acquire({ room: 'ROOMB', terminalId: 'parent-b' }).ok, true)
  const held = authority.acquire({ room: 'ROOMB', terminalId: 'worker-b' })
  assert.equal(held.ok, false)
  assert.equal(held.code, 'host_capacity')
  assert.match(held.reason, /3 live agent runtimes/)
  assert.match(held.reason, /Nothing was queued/)
  assert.match(held.reason, /Close a running lane, then try again/)
  assert.doesNotMatch(held.reason, /resumes when capacity returns/i)
})

test('duplicate admission is idempotent and room exit releases every lease', () => {
  const authority = new HostCapacityAuthority({ limit: 2 })
  assert.equal(authority.acquire({ room: 'ROOMA', terminalId: 'lane-a' }).code, 'admitted')
  assert.equal(authority.acquire({ room: 'ROOMA', terminalId: 'lane-a' }).code, 'already_admitted')
  assert.equal(authority.snapshot().active, 1)
  assert.equal(authority.releaseRoom('ROOMA'), 1)
  assert.deepEqual(authority.snapshot(), { active: 0, limit: 2, available: true })
})

test('configured ceiling can lower but never raise the twelve-lane safety maximum', () => {
  assert.equal(hostLaneLimit({}), 12)
  assert.equal(hostLaneLimit({ TP_HOST_LIVE_LANES: '8' }), 8)
  assert.equal(hostLaneLimit({ TP_HOST_LIVE_LANES: '99' }), 12)
  assert.equal(hostLaneLimit({ TP_HOST_LIVE_LANES: '0' }), 1)
})

test('deferred structured tabs wait until runtime cold-start for host admission', () => {
  const source = fs.readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
  for (const marker of ["event: 'term-open'", "event: 'code-open'"]) {
    const at = source.indexOf(marker)
    assert.ok(at >= 0, `${marker} exists`)
    const firstDeferredOpen = source.indexOf('openStructured({', at)
    assert.ok(firstDeferredOpen > at, `${marker} opens a structured tab`)
    const openCall = source.slice(firstDeferredOpen, firstDeferredOpen + 2_000)
    assert.match(openCall, /defer: true/, `${marker} leaves its structured runtime cold`)
    assert.doesNotMatch(source.slice(at, firstDeferredOpen), /acquireHostLane\(/, `${marker} does not lease capacity for a cold tab`)
  }

  const turnAt = source.indexOf("event: 'code-turn'")
  // The slice must cover the slash dispatcher that precedes the ordinary-turn admission
  // (grew past 24k with the 2026-10-07 busy checks for /clear, /compact and /review).
  const turn = source.slice(turnAt, turnAt + 32_000)
  assert.match(turn, /const admitRuntimeTurn = async/)
  assert.match(turn, /await ensureHostLane\(s\)/)
  assert.match(turn, /const hostAdmission = await admitRuntimeTurn\(\{ echo: true \}\)/)
  assert.match(source, /const hostLaneAdmissionPromises = new Map\(\)/)
  assert.match(source, /const pending = hostLaneAdmissionPromises\.get\(terminalId\)/)
  assert.match(source, /queueMicrotask\(\(\) => \{\s*if \(entry\?\.session\?\.started \|\| entry\?\.session\?\.turnActive\) return/)

  const restoreAt = source.indexOf('if (all.length) for (const rec of all)')
  const restore = source.slice(restoreAt, restoreAt + 8_000)
  assert.match(restore, /const startsImmediately = !shouldDeferStructuredRuntime/)
  assert.match(restore, /if \(startsImmediately\) \{\s*const hostAdmission = await acquireHostLane\(rec\.id\)/)
  assert.match(restore, /defer: deferRestore/)
})

test('every immediate agent runtime opener goes through host admission', () => {
  const source = fs.readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
  for (const marker of [
    "'open_main_terminal'",
    "'spawn_terminal'",
  ]) {
    const at = source.indexOf(marker)
    assert.ok(at >= 0, `${marker} exists`)
    const next = source.slice(at, at + 10_000)
    assert.match(next, /acquireHostLane\(/, `${marker} acquires host capacity before opening`)
  }

  const scheduleAdmissionAt = source.indexOf('admitRun: async ({ runId, terminalId, deadlineAt })')
  const scheduleOpenAt = source.indexOf('openTerminal: async ({ schedule', scheduleAdmissionAt)
  assert.ok(scheduleAdmissionAt >= 0 && scheduleOpenAt > scheduleAdmissionAt, 'scheduled-run admission precedes its opener')
  const scheduledAdmission = source.slice(scheduleAdmissionAt, scheduleOpenAt)
  assert.match(scheduledAdmission, /acquireHost: \(\) => acquireHostLane\(terminalId\)/,
    'scheduled runs reserve host capacity before their durable claim and opener')
})

test('a finished reviewable worker parks its runtime only after the durable result boundary', () => {
  const source = fs.readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')

  for (const adapter of ['claude-session.mjs', 'codex-session.mjs', 'hermes-session.mjs']) {
    const adapterSource = fs.readFileSync(new URL(`./${adapter}`, import.meta.url), 'utf8')
    assert.match(adapterSource, /async park\(\)/, `${adapter} exposes resumable process parking`)
  }

  const helperAt = source.indexOf('async function parkFinishedWorkerRuntime')
  assert.ok(helperAt >= 0, 'bridge owns one shared finished-worker parking boundary')
  const helper = source.slice(helperAt, helperAt + 2_500)
  assert.match(helper, /entry\.session\?\.park/)
  assert.match(helper, /if \(!parked\) return false/)
  assert.match(helper, /releaseHostLane\(entry\.id\)/)
  assert.doesNotMatch(helper, /endStructured\(/, 'parking keeps the worker lane visible for review')

  const ensureAt = source.indexOf('const ensureHostLane = async (entry) =>')
  const ensure = source.slice(ensureAt, ensureAt + 1_200)
  assert.match(ensure, /await entry\.runtimeParking/, 'a follow-up waits for parking to finish before reacquiring capacity')

  const emitAt = source.indexOf('const emitTail = (e) =>')
  const emit = source.slice(emitAt, emitAt + 2_000)
  const persistAt = emit.indexOf('if (!chrome) persist()')
  const parkAt = emit.indexOf('scheduleFinishedWorkerParking(entry)')
  assert.ok(persistAt >= 0 && parkAt > persistAt, 'parking starts only after the terminal event is persisted')
})
