import test from 'node:test'
import assert from 'node:assert/strict'
import { RECAP, createRecapQueue, lastRecappedTurnRev, normalizeRecapText, recapDecision, runNativeRecap } from './session-recap.mjs'

const now = 10_000_000
const base = { runtime: 'claude', sessionId: 's1', turnRev: 4, lastRecapTurnRev: 2, lastActivityAt: now - 60_000, now }

test('manual recap needs only a Claude session that is not already recapping', () => {
  assert.equal(recapDecision({ ...base, reason: 'manual', turnActive: true, lastActivityAt: 0 }).ok, true, 'manual ignores busy/cold, like native /recap')
  assert.equal(recapDecision({ ...base, reason: 'manual', runtime: 'codex' }).code, 'runtime')
  assert.equal(recapDecision({ ...base, reason: 'manual', sessionId: null }).code, 'no_session')
  assert.equal(recapDecision({ ...base, reason: 'manual', inFlight: true }).code, 'in_flight')
  assert.equal(recapDecision({ ...base, reason: 'manual', lastRecapAt: now - 5_000 }).code, 'cooldown')
  assert.equal(recapDecision({ ...base, reason: 'manual', lastRecapAt: now - RECAP.manualCooldownMs - 1 }).ok, true)
  assert.equal(recapDecision({ ...base, reason: 'manual', nativeRecap: false }).code, 'unsupported')
  assert.equal(recapDecision({ ...base, reason: 'manual', nativeRecap: null }).ok, true, 'not booted yet: the output check decides')
})

test('away recap: idle, work settled after the person left, once per turn, warm cache', () => {
  const left = now - 10 * 60_000
  assert.equal(recapDecision({ ...base, reason: 'away', since: left }).ok, true)
  assert.equal(recapDecision({ ...base, reason: 'away', since: now - 30_000 }).code, 'watched', 'work that settled before they left was watched')
  assert.equal(recapDecision({ ...base, reason: 'away', since: left, nativeRecap: false }).code, 'unsupported')
  assert.equal(recapDecision({ ...base, reason: 'away', since: left, hostHeld: true }).code, 'host_held')
  assert.equal(recapDecision({ ...base, reason: 'away', turnActive: true }).code, 'busy')
  assert.equal(recapDecision({ ...base, reason: 'away', lastRecapTurnRev: 4 }).code, 'no_new_work', 'one recap per turn revision')
  assert.equal(recapDecision({ ...base, reason: 'away', since: now - RECAP.warmWindowMs - 60_000, lastActivityAt: now - RECAP.warmWindowMs - 1 }).code, 'cold')
  assert.equal(recapDecision({ ...base, reason: 'away', since: left, lastActivityAt: 0 }).code, 'watched')
})

test('recap text is cleaned and bounded', () => {
  assert.equal(normalizeRecapText('  You fixed the test.\n Next: ship it. (disable recaps in /config)'), 'You fixed the test. Next: ship it.')
  assert.equal(normalizeRecapText(''), '')
  const long = normalizeRecapText('x'.repeat(RECAP.maxChars + 50))
  assert.equal(long.length, RECAP.maxChars)
  assert.ok(long.endsWith('…'))
})

const fakeQuery = (messages, seen) => (args) => {
  seen.push(args)
  return (async function * () { for (const message of messages) yield message })()
}

test('runs the native /recap on a throwaway fork of the lane session', async () => {
  const seen = []
  const result = await runNativeRecap({
    queryImpl: fakeQuery([
      { type: 'system', subtype: 'init', session_id: 'fork-1' },
      { type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'draft' }] } },
      { type: 'result', subtype: 'success', num_turns: 0, result: 'You were fixing the login test; next, replace sleep with waitFor.' },
    ], seen),
    sessionId: 'lane-session', cwd: '/repo', model: 'claude-sonnet-4-6', env: { A: '1' }, humanRequested: true,
  })
  assert.deepEqual(result, { ok: true, text: 'You were fixing the login test; next, replace sleep with waitFor.' })
  const { prompt, options } = seen[0]
  const sent = []
  for await (const message of prompt) sent.push(message)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].message.content, '/recap')
  assert.deepEqual(sent[0].origin, { kind: 'human' }, 'a person typed /recap')
  assert.equal(options.resume, 'lane-session')
  assert.equal(options.forkSession, true)
  assert.equal(options.persistSession, false, 'the fork leaves no transcript behind')
  assert.deepEqual(options.settingSources, [])
  assert.deepEqual(options.mcpServers, {})
  assert.equal(options.cwd, '/repo')
  assert.equal(options.model, 'claude-sonnet-4-6')
  assert.equal((await options.canUseTool('Bash', {})).behavior, 'deny')
})

test('automatic recaps are not stamped human', async () => {
  const seen = []
  await runNativeRecap({ queryImpl: fakeQuery([{ type: 'result', subtype: 'success', num_turns: 0, result: 'ok recap text' }], seen), sessionId: 's' })
  for await (const message of seen[0].prompt) assert.equal(message.origin, undefined)
})

test('only the local native command counts; model fallthrough and refusals are dropped', async () => {
  const realModel = [{ type: 'assistant', message: { model: 'claude-haiku-4-5', content: [{ type: 'text', text: 'Sure! Here is a recap of everything.' }] } }, { type: 'result', subtype: 'success', num_turns: 1, result: 'Sure! Here is a recap of everything.' }]
  assert.deepEqual(await runNativeRecap({ queryImpl: fakeQuery(realModel, []), sessionId: 's' }), { ok: false, message: 'not a native recap' })
  const gate = [{ type: 'result', subtype: 'success', num_turns: 0, result: "/recap only runs when you ask for it yourself in this session; a routine or another program can't request it." }]
  assert.equal((await runNativeRecap({ queryImpl: fakeQuery(gate, []), sessionId: 's' })).ok, false)
})

test('falls back to the assistant text, and reports failures and native refusals', async () => {
  assert.deepEqual(await runNativeRecap({ queryImpl: fakeQuery([{ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Recap from assistant.' }] } }, { type: 'result', subtype: 'success', num_turns: 0, result: '' }], []), sessionId: 's' }), { ok: true, text: 'Recap from assistant.' })
  assert.equal((await runNativeRecap({ queryImpl: fakeQuery([{ type: 'result', subtype: 'error_during_execution', is_error: true }], []), sessionId: 's' })).ok, false)
  assert.equal((await runNativeRecap({ queryImpl: fakeQuery([{ type: 'result', subtype: 'success', num_turns: 0, result: "Couldn't generate a recap. Run with --debug for details." }], []), sessionId: 's' })).ok, false)
  assert.equal((await runNativeRecap({ queryImpl: () => { throw new Error('boom') }, sessionId: 's' })).message, 'boom')
  assert.equal((await runNativeRecap({ sessionId: 's' })).ok, false)
})

test('a hung recap times out instead of blocking the lane', async () => {
  const hanging = ({ options }) => (async function * () {
    await new Promise((resolve) => options.abortController.signal.addEventListener('abort', resolve))
    yield * []
    throw new Error('aborted')
  })()
  const result = await runNativeRecap({ queryImpl: hanging, sessionId: 's', timeoutMs: 30 })
  assert.deepEqual(result, { ok: false, message: 'recap timed out' })
})

test('recaps run one at a time on the host, and a failure does not stall the queue', async () => {
  const run = createRecapQueue()
  let active = 0, peak = 0
  const job = (ms, fail = false) => async () => { active++; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, ms)); active--; if (fail) throw new Error('x'); return ms }
  const results = await Promise.allSettled([run(job(20)), run(job(5, true)), run(job(5))])
  assert.equal(peak, 1)
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled'])
})

test('restored lanes remember which turn was already recapped', () => {
  assert.equal(lastRecappedTurnRev([{ kind: 'result', turnRev: 5 }, { kind: 'recap', turnRev: 3 }, { kind: 'recap', turnRev: 4 }]), 4)
  assert.equal(lastRecappedTurnRev([]), 0)
})
