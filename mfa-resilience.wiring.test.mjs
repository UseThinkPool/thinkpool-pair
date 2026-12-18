import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Source-shape contracts (skipped against the minified packed artifact).
const here = new URL('.', import.meta.url)
const account = readFileSync(new URL('account.mjs', here), 'utf8')

test('a failed claim heartbeat is never read as another device taking over', () => {
  const start = account.indexOf('const refreshClaim = async () => {')
  const body = account.slice(start, account.indexOf('// ── pair-bus plumbing', start))
  assert.match(body, /const \{ data, error \} = await withTimeout\(sb\.rpc\('claim_bridge'/)
  assert.match(body, /if \(error\) \{[\s\S]{0,200}isMfaRequiredError\(error\)\) keepFresh\.refreshNow\([\s\S]{0,200}throw /)
  // The error branch must run before any held/standby decision is derived from data.
  assert.ok(body.indexOf('if (error) {') < body.indexOf('const held = !!c?.held'))
  assert.match(body, /catch \{[\s\S]{0,200}return claimHeld/)
})

// The Dispatch conductor's deferred-tool bypass was removed 2026-12-16 with Dispatch
// itself: the `blockSubagents && toolName === 'ToolSearch'` auto-allow no longer exists,
// so there is no conductor-only deferred-tool path left to assert here.
