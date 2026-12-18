import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { startClaudeSession } from './claude-session.mjs'
import { startCodexSession } from './codex-session.mjs'
import { startHermesSession } from './hermes-session.mjs'

const denied = () => ({ ok: false, reason: 'Host memory is critically low (6% available). Existing lanes stay connected.' })

test('all structured runtimes refuse their cold start without spawning', () => {
  for (const [name, make] of [
    ['claude', (events) => startClaudeSession({ cwd: process.cwd(), env: process.env, lazy: true, onEvent: (e) => events.push(e), requestPermission: async () => 'deny', admitStart: denied })],
    ['codex', (events) => startCodexSession({ cwd: process.cwd(), env: process.env, onEvent: (e) => events.push(e), requestPermission: async () => 'deny', appServerGate: () => ({ enabled: false }), spawnImpl: () => { throw new Error('must not spawn') }, admitStart: denied })],
    ['hermes', (events) => startHermesSession({ cwd: process.cwd(), env: process.env, lazy: true, onEvent: (e) => events.push(e), requestPermission: async () => 'deny', clientFactory: () => { throw new Error('must not spawn') }, admitStart: denied })],
  ]) {
    const events = []
    const session = make(events)
    assert.equal(session.sendTurn('do work'), false, `${name} accepted a cold turn`)
    assert.match(events.at(-1)?.message || '', /critically low/i, `${name} did not surface the refusal`)
    session.end()
  }
})

test('the shared guard is wired to every host-pressure boundary', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url))
  const bridge = fs.readFileSync(path.join(dir, 'bridge.mjs'), 'utf8')
  const account = fs.readFileSync(path.join(dir, 'account.mjs'), 'utf8')
  const service = fs.readFileSync(path.join(dir, 'service.mjs'), 'utf8')
  for (const phrase of [
    'start another Cascade conductor',
    'start another worker lane',
    'start this agent runtime',
    'start the ${cmd} terminal',
  ]) assert.ok(bridge.includes(phrase), `bridge missing memory admission: ${phrase}`)
  // Flow (removed 2026-12-16) no longer cold-starts a conductor or lane, so it needs no
  // memory admission; the two Dispatch phrases must stay gone.
  assert.ok(!bridge.includes('start the Dispatch conductor'), 'Flow conductor start must stay removed')
  assert.ok(!bridge.includes('start another Dispatch lane'), 'Flow lane start must stay removed')
  assert.match(account, /hostMemoryAdmission\(`spawn the room bridge/)
  assert.match(service, /admit\('stage a bridge runtime update'\)/)
})
