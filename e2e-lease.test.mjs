import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = mkdtempSync(resolve(tmpdir(), 'tp-e2e-lease-test-'))
const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '../.claude/skills/thinkpool-cascade/scripts/e2e-lease.sh')
// This contract covers a repo-local Cascade helper, not the npm runtime. The
// packed-artifact harness copies test entrypoints beside the tarball, where the
// intentionally unshipped .claude script does not exist.
const leaseTest = existsSync(SCRIPT) ? test : test.skip
let sequence = 0

function room() { sequence += 1; return `lease-test-${process.pid}-${sequence}` }
function env(extra = {}) {
  return { ...process.env, TP_E2E_LEASE_ROOT: ROOT, WAIT_SECS: '0', STALE_SECS: '60', CASCADE_ID: 'lease-test', ...extra }
}
function run(args, extra = {}) {
  return spawnSync('sh', [SCRIPT, ...args], { encoding: 'utf8', env: env(extra) })
}
function lockPath(id) { return resolve(ROOT, `tp-e2e-lease-${id}`) }
function ownerPath(id) { return resolve(ROOT, `tp-e2e-lease-${id}.owner`) }
function receiptPath(id) { return resolve(ROOT, `tp-e2e-lease-${id}.receipt-${process.pid}`) }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }
async function waitForLock(id) {
  for (let i = 0; i < 100; i++) {
    // mkdir establishes exclusion before the holder receipt is durable. A
    // foreign release may legitimately see the short in-progress interval,
    // so wait for both pieces of an acquired lease rather than just mkdir.
    if (existsSync(lockPath(id)) && existsSync(ownerPath(id))) return
    await sleep(10)
  }
  assert.fail(`lease ${id} was never acquired`)
}
async function waitForFile(path) {
  for (let i = 0; i < 100; i++) {
    if (existsSync(path)) return
    await sleep(10)
  }
  assert.fail(`expected ${path}`)
}
function waitForExit(child) {
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
}

test.after(() => rmSync(ROOT, { recursive: true, force: true }))

leaseTest('two processes: a foreign release cannot remove the holder lease', async () => {
  const id = room()
  const releaseHolder = resolve(ROOT, `${id}.release-holder`)
  // Some /bin/sh implementations tail-exec the final release command, changing
  // its PPID and therefore the implicit receipt identity. Carry one explicit test
  // token across both script invocations so this test exercises foreign-release
  // fencing rather than shell-specific process optimization.
  const holder = spawn('sh', ['-c', '"$0" take "$1" && while [ ! -e "$2" ]; do sleep 1; done && "$0" release "$1"', SCRIPT, id, releaseHolder], { env: env({ WAIT_SECS: '3', TP_E2E_LEASE_TOKEN: 'holder-owner' }) })
  await waitForLock(id)

  const foreign = run(['release', id], { WAIT_SECS: '3' })
  let foreignError = null
  try {
    assert.equal(foreign.status, 0)
    assert.match(foreign.stdout, /not owner/)
    assert.match(run(['status', id]).stdout, /HELD/)
  } catch (error) {
    foreignError = error
  }

  writeFileSync(releaseHolder, '')
  assert.deepEqual(await waitForExit(holder), { code: 0, signal: null })
  if (foreignError) throw foreignError
  assert.match(run(['status', id]).stdout, /free/)
})

leaseTest('stale recovery replaces an expired receipt and the new owner can release', () => {
  const id = room()
  assert.equal(run(['take', id], { TP_E2E_LEASE_TOKEN: 'stale-owner' }).status, 0)
  const old = new Date(Date.now() - 5_000)
  utimesSync(lockPath(id), old, old)

  const stolen = run(['take', id], { TP_E2E_LEASE_TOKEN: 'fresh-owner', STALE_SECS: '0' })
  assert.equal(stolen.status, 0)
  assert.match(stolen.stdout, /stealing stale lock/)
  assert.match(run(['release', id], { TP_E2E_LEASE_TOKEN: 'fresh-owner' }).stdout, /released/)
  assert.match(run(['status', id]).stdout, /free/)
})

leaseTest('timeout leaves the holder untouched, while an EXIT trap releases its own lease', () => {
  const id = room()
  assert.equal(run(['take', id], { TP_E2E_LEASE_TOKEN: 'holder' }).status, 0)
  const timedOut = run(['take', id], { TP_E2E_LEASE_TOKEN: 'waiter', WAIT_SECS: '0' })
  assert.equal(timedOut.status, 1)
  assert.match(timedOut.stdout, /TIMEOUT/)
  assert.match(run(['status', id]).stdout, /HELD/)
  assert.match(run(['release', id], { TP_E2E_LEASE_TOKEN: 'holder' }).stdout, /released/)

  const trapped = spawnSync('sh', ['-c', '"$0" take "$1" || exit $?; trap \'"$0" release "$1"; exit 143\' TERM; kill -TERM $$', SCRIPT, id], { encoding: 'utf8', env: env() })
  assert.equal(trapped.status, 143)
  assert.match(trapped.stdout, /released/)
  assert.match(run(['status', id]).stdout, /free/)
})

leaseTest('release is idempotent for the same trap-compatible caller', () => {
  const id = room()
  const result = spawnSync('sh', ['-c', '"$0" take "$1" && "$0" release "$1" && "$0" release "$1"', SCRIPT, id], { encoding: 'utf8', env: env() })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /released/)
  assert.match(result.stdout, /already free/)
})

leaseTest('lease state is private and a normal release leaves no receipt or metadata', () => {
  const id = room()
  assert.equal(run(['take', id], { TP_E2E_LEASE_TOKEN: 'cleanup-owner' }).status, 0)
  assert.equal(statSync(lockPath(id)).mode & 0o777, 0o700)
  assert.equal(statSync(ownerPath(id)).mode & 0o777, 0o600)
  assert.equal(statSync(receiptPath(id)).mode & 0o777, 0o600)
  assert.match(run(['release', id], { TP_E2E_LEASE_TOKEN: 'cleanup-owner' }).stdout, /released/)
  assert.equal(existsSync(lockPath(id)), false)
  assert.equal(existsSync(ownerPath(id)), false)
  assert.equal(existsSync(receiptPath(id)), false)
})

leaseTest('stale replacement cannot slip between old-owner check and removal', async () => {
  const id = room()
  const ready = resolve(ROOT, `${id}.release-ready`)
  const proceed = resolve(ROOT, `${id}.release-proceed`)
  assert.equal(run(['take', id], { TP_E2E_LEASE_TOKEN: 'old-owner' }).status, 0)
  const old = new Date(Date.now() - 5_000)
  utimesSync(lockPath(id), old, old)

  // Pause the old owner after its exact-match check, while it holds the
  // mutation mutex. A stale contender must wait rather than replacing the
  // directory and being deleted by that old release.
  const oldRelease = spawn('sh', [SCRIPT, 'release', id], {
    env: env({ TP_E2E_LEASE_TOKEN: 'old-owner', TP_E2E_LEASE_TEST_RELEASE_READY: ready, TP_E2E_LEASE_TEST_RELEASE_CONTINUE: proceed, WAIT_SECS: '3' }),
  })
  await waitForFile(ready)
  const replacement = spawn('sh', [SCRIPT, 'take', id], { env: env({ TP_E2E_LEASE_TOKEN: 'new-owner', WAIT_SECS: '3', STALE_SECS: '0' }) })
  await sleep(100)
  let blockedError = null
  try {
    assert.equal(replacement.exitCode, null, 'contender is serialized behind old release')
  } catch (error) {
    blockedError = error
  }
  // Always release the deliberately paused child before surfacing an
  // assertion. A platform-specific script failure must fail CI, not hang it.
  writeFileSync(proceed, '')
  assert.deepEqual(await waitForExit(oldRelease), { code: 0, signal: null })
  assert.deepEqual(await waitForExit(replacement), { code: 0, signal: null })
  if (blockedError) throw blockedError
  assert.match(run(['status', id]).stdout, /HELD/)
  assert.match(run(['release', id], { TP_E2E_LEASE_TOKEN: 'new-owner' }).stdout, /released/)
})
