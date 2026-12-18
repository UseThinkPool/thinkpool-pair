import test from 'node:test'
import assert from 'node:assert/strict'
import { connectionFailure, createConnectionDiagnostics, createRecoveryDiagnosticsReceiver } from './recovery-diagnostics.mjs'

test('connection failures retain their bounded categories without raw error text', () => {
  for (const [message, expected] of [
    ['JWT expired: private-token', 'auth-expired'],
    ['Unauthorized topic: private-room', 'authorization'],
    ['Channel timed out', 'timeout'],
    ['WebSocket connection failed', 'transport'],
    ['Unclassified private failure', 'unknown'],
    ['', 'unknown'],
  ]) assert.equal(connectionFailure(new Error(message)), expected)
})

test('connection diagnostics retain a bounded, redacted trace across offline reload', () => {
  let stored = '', time = 1000
  const storage = { getItem: () => stored, setItem: (_key, value) => { stored = value } }
  const options = { storage, key: 'room', now: () => time, randomId: () => 'test-client', platform: 'ios' }
  const first = createConnectionDiagnostics(options)
  for (let i = 0; i < 50; i++) first.record('build', { attempt: i, token: 'secret', message: 'private text', url: '/private-path' })
  first.record('error', { failure: connectionFailure(new Error('JWT expired: secret-token')), state: 'CHANNEL_ERROR' })
  first.record('offline')
  time += 20_000
  const restored = createConnectionDiagnostics(options)
  restored.record('joined', { ms: 1200, socket: 'open' })
  const report = restored.snapshot()
  assert.equal(report.entries.length, 32)
  assert.equal(report.clientId, 'test-client')
  assert.equal(report.platform, 'ios')
  assert.equal(report.entries.at(-3).failure, 'auth-expired')
  assert.equal(report.entries.at(-2).ageMs, 20_000)
  assert.equal(report.entries.at(-1).ms, 1200)
  assert.doesNotMatch(JSON.stringify(report), /secret|private/)
  restored.record('phase', { state: 'caught-up' })
  assert.equal(restored.snapshot().entries.at(-1).state, 'caught-up', 'successful convergence must remain distinguishable from an expired sync timer')
})

test('bridge diagnostics reject malformed/flooded frames and allowlist every logged field', () => {
  let time = 100_000
  const reports = []
  const receive = createRecoveryDiagnosticsReceiver({ now: () => time, emit: report => reports.push(report) })
  const report = { version: 1, clientId: 'phone', platform: 'ios', secret: 'never-log', entries: [{ event: 'error', state: 'CHANNEL_ERROR', failure: 'authorization', message: 'never-log' }] }
  assert.equal(receive(report), true)
  assert.doesNotMatch(JSON.stringify(reports), /never-log/)
  assert.equal(receive(report), false)
  assert.equal(receive({ ...report, clientId: 'x\ninjected' }), false)
  assert.equal(receive({ ...report, entries: Array(33).fill({ event: 'joined' }) }), false)
  for (let i = 0; i < 30; i++) receive({ ...report, clientId: `client-${i}` })
  assert.equal(reports.length, 12)
  time += 60_000
  assert.equal(receive(report), true)
})
