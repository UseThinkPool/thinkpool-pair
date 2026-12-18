import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { acquireScheduledRunAdmission, inspectScheduledRunAdmissions, releaseScheduledRunAdmission } from './scheduled-run-admission.mjs'

const execFileAsync = promisify(execFile)
const roots = new Set()
const tempRoot = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'tp-scheduled-admission-'))
  roots.add(root)
  return root
}
test.after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

const limits = { machineMax: 2, perWindowCap: 4, windowMs: 1_000, maxLeaseMs: 10_000 }

test('acquires and releases only the exact run/terminal/token lease', async () => {
  const root = tempRoot()
  const admitted = await acquireScheduledRunAdmission({ root, runId: 'schedule-1:occurrence-1', terminalId: 'term-1', now: 1_000, deadlineAt: 5_000, limits })
  assert.equal(admitted.ok, true)
  assert.equal((await inspectScheduledRunAdmissions({ root, now: 1_001, limits })).active, 1)
  assert.deepEqual(await releaseScheduledRunAdmission({ root, runId: 'schedule-1:occurrence-1', terminalId: 'term-1', token: '00000000-0000-4000-8000-000000000000', now: 1_002, limits }), { ok: false, code: 'lease_mismatch' })
  assert.equal((await inspectScheduledRunAdmissions({ root, now: 1_003, limits })).active, 1)
  assert.deepEqual(await releaseScheduledRunAdmission({ root, ...admitted.lease, now: 1_004, limits }), { ok: true, code: 'released' })
  assert.deepEqual(await releaseScheduledRunAdmission({ root, ...admitted.lease, now: 1_005, limits }), { ok: true, code: 'already_released' })
})

test('enforces the host-wide active cap independently of the burst cap', async () => {
  const root = tempRoot()
  const policy = { ...limits, machineMax: 2, perWindowCap: 20 }
  assert.equal((await acquireScheduledRunAdmission({ root, runId: 'run-a', terminalId: 'term-a', now: 1_000, deadlineAt: 5_000, limits: policy })).ok, true)
  assert.equal((await acquireScheduledRunAdmission({ root, runId: 'run-b', terminalId: 'term-b', now: 1_001, deadlineAt: 5_000, limits: policy })).ok, true)
  assert.deepEqual(await acquireScheduledRunAdmission({ root, runId: 'run-c', terminalId: 'term-c', now: 1_002, deadlineAt: 5_000, limits: policy }), { ok: false, code: 'machine_cap' })
})

test('release frees active capacity but never replenishes the global burst window', async () => {
  const root = tempRoot()
  const policy = { ...limits, machineMax: 10, perWindowCap: 2 }
  const first = await acquireScheduledRunAdmission({ root, runId: 'run-a', terminalId: 'term-a', now: 1_000, deadlineAt: 5_000, limits: policy })
  const second = await acquireScheduledRunAdmission({ root, runId: 'run-b', terminalId: 'term-b', now: 1_001, deadlineAt: 5_000, limits: policy })
  await releaseScheduledRunAdmission({ root, ...first.lease, now: 1_002, limits: policy })
  await releaseScheduledRunAdmission({ root, ...second.lease, now: 1_003, limits: policy })
  assert.deepEqual(await acquireScheduledRunAdmission({ root, runId: 'run-c', terminalId: 'term-c', now: 1_004, deadlineAt: 5_000, limits: policy }), { ok: false, code: 'burst_cap', retryAt: 2_000 })
  assert.equal((await acquireScheduledRunAdmission({ root, runId: 'run-c', terminalId: 'term-c', now: 2_001, deadlineAt: 6_000, limits: policy })).ok, true)
})

test('expired crash leases prune at their exact deadline', async () => {
  const root = tempRoot()
  const policy = { ...limits, machineMax: 1, perWindowCap: 20 }
  assert.equal((await acquireScheduledRunAdmission({ root, runId: 'crashed', terminalId: 'dead-term', now: 1_000, deadlineAt: 2_000, limits: policy })).ok, true)
  assert.equal((await acquireScheduledRunAdmission({ root, runId: 'blocked', terminalId: 'term-b', now: 1_999, deadlineAt: 5_000, limits: policy })).code, 'machine_cap')
  assert.equal((await acquireScheduledRunAdmission({ root, runId: 'replacement', terminalId: 'term-c', now: 2_000, deadlineAt: 5_000, limits: policy })).ok, true)
})

test('duplicate exact identities and malformed or unsafe persistence fail closed', async () => {
  const root = tempRoot()
  const admitted = await acquireScheduledRunAdmission({ root, runId: 'run-a', terminalId: 'term-a', now: 1_000, deadlineAt: 5_000, limits })
  assert.equal(admitted.ok, true)
  assert.equal((await acquireScheduledRunAdmission({ root, runId: 'run-a', terminalId: 'term-a', now: 1_001, deadlineAt: 5_000, limits })).code, 'duplicate_lease')
  assert.equal((await acquireScheduledRunAdmission({ root, runId: 'run-a', terminalId: 'term-b', now: 1_001, deadlineAt: 5_000, limits })).code, 'duplicate_run')
  assert.equal((await acquireScheduledRunAdmission({ root, runId: 'run-b', terminalId: 'term-a', now: 1_001, deadlineAt: 5_000, limits })).code, 'duplicate_terminal')

  const corrupt = tempRoot()
  mkdirSync(corrupt, { recursive: true })
  writeFileSync(path.join(corrupt, 'scheduled-run-admission.json'), '{"version":1,"leases":')
  assert.deepEqual(await acquireScheduledRunAdmission({ root: corrupt, runId: 'run-b', terminalId: 'term-b', now: 1_000, deadlineAt: 5_000, limits }), { ok: false, code: 'admission_unavailable' })
  assert.equal(readFileSync(path.join(corrupt, 'scheduled-run-admission.json'), 'utf8'), '{"version":1,"leases":')

  assert.equal((await acquireScheduledRunAdmission({ root, runId: '../../escape', terminalId: 'term', now: 1_000, deadlineAt: 5_000, limits })).code, 'invalid_admission_request')
  assert.equal((await acquireScheduledRunAdmission({ root, runId: 'run', terminalId: 'term', now: 1_000, deadlineAt: 50_000, limits })).code, 'invalid_admission_request')
})

test('lowering a cap never truncates or forgets existing active leases', async () => {
  const root = tempRoot()
  const original = { ...limits, machineMax: 4, perWindowCap: 20 }
  for (let index = 0; index < 3; index++) {
    assert.equal((await acquireScheduledRunAdmission({
      root, runId: `run-${index}`, terminalId: `term-${index}`, now: 1_000 + index, deadlineAt: 5_000, limits: original,
    })).ok, true)
  }
  const lowered = { ...original, machineMax: 2 }
  assert.equal((await inspectScheduledRunAdmissions({ root, now: 1_010, limits: lowered })).active, 3)
  assert.equal((await acquireScheduledRunAdmission({ root, runId: 'run-new', terminalId: 'term-new', now: 1_011, deadlineAt: 5_000, limits: lowered })).code, 'machine_cap')
})

test('ledger is owner-only and contains only bounded hashes/timestamps', async () => {
  const root = tempRoot()
  await acquireScheduledRunAdmission({ root, runId: 'private-room:private-run', terminalId: 'private-terminal', now: 1_000, deadlineAt: 5_000, limits })
  const file = path.join(root, 'scheduled-run-admission.json')
  assert.equal(lstatSync(file).mode & 0o777, 0o600)
  const raw = readFileSync(file, 'utf8')
  assert.doesNotMatch(raw, /private-room|private-run|private-terminal/)
  const ledger = JSON.parse(raw)
  assert.deepEqual(Object.keys(ledger).sort(), ['leases', 'spawnTimes', 'version'])
  assert.deepEqual(Object.keys(ledger.leases[0]).sort(), ['acquiredAt', 'expiresAt', 'runKey', 'terminalKey', 'tokenHash'])
  assert.equal(ledger.leases[0].runKey.length, 64)
  assert.equal(ledger.leases[0].terminalKey.length, 64)
  assert.equal(ledger.leases[0].tokenHash.length, 64)
})

const writeLockOwner = (lock, pid) => {
  mkdirSync(lock, { recursive: true })
  writeFileSync(path.join(lock, 'owner'), JSON.stringify({
    pid, token: '00000000-0000-4000-8000-000000000000', createdAt: 1,
  }), { mode: 0o600 })
  const old = new Date(Date.now() - 60_000)
  utimesSync(lock, old, old)
}

test('stale recovery requires an owner PID the OS proves dead', async () => {
  const liveRoot = tempRoot()
  writeLockOwner(path.join(liveRoot, '.scheduled-run-admission.lock'), process.pid)
  assert.deepEqual(await acquireScheduledRunAdmission({
    root: liveRoot, runId: 'run-live', terminalId: 'term-live', now: 1_000, deadlineAt: 5_000, limits,
    staleLockMs: 10, lockWaitMs: 20, retryMs: 2,
  }), { ok: false, code: 'admission_unavailable' })

  const { stdout } = await execFileAsync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'])
  const deadPid = Number(stdout)
  const staleRoot = tempRoot()
  const staleLock = path.join(staleRoot, '.scheduled-run-admission.lock')
  writeLockOwner(staleLock, deadPid)
  assert.equal((await acquireScheduledRunAdmission({
    root: staleRoot, runId: 'run-a', terminalId: 'term-a', now: 1_000, deadlineAt: 5_000, limits,
    staleLockMs: 10, lockWaitMs: 100, retryMs: 1,
  })).ok, true)

  const freshRoot = tempRoot()
  mkdirSync(path.join(freshRoot, '.scheduled-run-admission.lock'), { recursive: true })
  assert.deepEqual(await acquireScheduledRunAdmission({
    root: freshRoot, runId: 'run-b', terminalId: 'term-b', now: 1_000, deadlineAt: 5_000, limits,
    staleLockMs: 60_000, lockWaitMs: 20, retryMs: 2,
  }), { ok: false, code: 'admission_unavailable' })
})

const workerSource = `
  import { acquireScheduledRunAdmission } from ${JSON.stringify(new URL('./scheduled-run-admission.mjs', import.meta.url).href)};
  const [root, n, machineMax, perWindowCap] = process.argv.slice(1);
  const result = await acquireScheduledRunAdmission({
    root, runId: 'run-' + n, terminalId: 'term-' + n,
    now: 1000, deadlineAt: 5000,
    limits: { machineMax: Number(machineMax), perWindowCap: Number(perWindowCap), windowMs: 1000, maxLeaseMs: 10000 },
    lockWaitMs: 5000, staleLockMs: 10000, retryMs: 2,
  });
  process.stdout.write(JSON.stringify(result));
`
const concurrentAdmissions = async (root, count, machineMax, perWindowCap) => Promise.all(
  Array.from({ length: count }, async (_, index) => {
    const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', workerSource, root, String(index), String(machineMax), String(perWindowCap)])
    return JSON.parse(stdout)
  }),
)

test('concurrent room child processes cannot exceed the host machine lease cap', async () => {
  const root = tempRoot()
  const results = await concurrentAdmissions(root, 16, 4, 20)
  assert.equal(results.filter((result) => result.ok).length, 4)
  assert.equal(results.filter((result) => result.code === 'machine_cap').length, 12)
  assert.deepEqual(await inspectScheduledRunAdmissions({ root, now: 1_001, limits: { machineMax: 4, perWindowCap: 20, windowMs: 1_000, maxLeaseMs: 10_000 } }), {
    ok: true, code: 'inspected', active: 4, burst: 4, nextExpiryAt: 5_000,
  })
})

test('concurrent room child processes cannot exceed the host burst window', async () => {
  const root = tempRoot()
  const results = await concurrentAdmissions(root, 16, 20, 6)
  assert.equal(results.filter((result) => result.ok).length, 6)
  assert.equal(results.filter((result) => result.code === 'burst_cap').length, 10)
})
