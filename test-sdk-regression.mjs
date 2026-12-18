import { test } from 'node:test'
import assert from 'node:assert/strict'
import { askUserQuestionRegression } from './claude-session.mjs'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { requiresSdkAdmission, sdkSmokePassed } from './sdk-admission.mjs'

const BRIDGE = dirname(fileURLToPath(import.meta.url))

// Regression guard for the AskUserQuestion gate. A caret SDK bump (^0.3.x) flipped
// the tool from unconditionally-enabled to canUseTool-gated and silently killed the
// multiple-choice card (2026-07-08). The bridge now asserts the SDK's init tools[]
// still advertises AskUserQuestion; these lock the pure check so a future gate-change
// is caught loudly, and so an unknown message shape never false-alarms.

test('tools[] includes AskUserQuestion → no regression (null)', () => {
  const tools = ['Read', 'Bash', 'Edit', 'AskUserQuestion', 'WebSearch']
  assert.equal(askUserQuestionRegression(tools, '0.3.199'), null)
})

test('tools[] present but MISSING AskUserQuestion → loud [SDK-REGRESSION] naming the version', () => {
  const tools = ['Read', 'Bash', 'Edit', 'WebSearch']
  const out = askUserQuestionRegression(tools, '0.3.204')
  assert.ok(typeof out === 'string', 'expected a reason string')
  assert.match(out, /\[SDK-REGRESSION\]/)
  assert.match(out, /0\.3\.204/, 'must name the offending SDK version')
  assert.match(out, /AskUserQuestion/)
})

test('empty tools[] → regression (the tool is genuinely gone)', () => {
  const out = askUserQuestionRegression([], '0.3.204')
  assert.ok(typeof out === 'string' && out.includes('[SDK-REGRESSION]'))
})

test('no tools[] in the message shape → fail OPEN (null), never a false alarm', () => {
  assert.equal(askUserQuestionRegression(undefined, '0.3.199'), null)
  assert.equal(askUserQuestionRegression(null, '0.3.199'), null)
  assert.equal(askUserQuestionRegression('AskUserQuestion', '0.3.199'), null) // string, not an array
  assert.equal(askUserQuestionRegression({ 0: 'AskUserQuestion' }, '0.3.199'), null)
})

test('missing version → still reports (labelled unknown), never throws', () => {
  const out = askUserQuestionRegression(['Read'], undefined)
  assert.ok(out.includes('[SDK-REGRESSION]') && out.includes('unknown'))
})

test('SDK admission is required only for a room that could serve agent turns', () => {
  assert.equal(requiresSdkAdmission([]), false, 'account mode remains available for repair')
  assert.equal(requiresSdkAdmission(['verify-sdk']), false, 'diagnostic command reports the smoke result')
  assert.equal(requiresSdkAdmission(['ROOM42']), true)
  assert.equal(sdkSmokePassed('SMOKE:PASS:0.3.210'), true)
  assert.equal(sdkSmokePassed('SMOKE:FAIL:fixture:incompatible'), false)
})

test('injected incompatible SDK smoke refuses room startup before it can serve turns', () => {
  const home = mkdtempSync(join(os.tmpdir(), 'thinkpool-sdk-admission-'))
  try {
    const r = spawnSync(process.execPath, ['bridge.mjs', 'ROOM42', '--headless'], {
      cwd: BRIDGE,
      encoding: 'utf8',
      env: { ...process.env, HOME: home, TP_SDK_SMOKE_PATH: join(BRIDGE, 'test-fixtures', 'sdk-smoke-fail.mjs') },
    })
    assert.equal(r.status, 1, `expected failed admission, got ${r.status}: ${r.stderr}`)
    assert.match(r.stderr, /refusing to serve agent turns/)
    assert.doesNotMatch(r.stderr, /relaying room/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
