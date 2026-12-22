import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { structuredRuntimeForCommand, structuredRuntimeMetadata, structuredRuntimeRoleSupported, structuredRuntimeSupportsFlow } from './runtime-registry.mjs'
import { runtimeSupportsCapability } from './runtime-contract.mjs'
import { startStructuredSession } from './runtime-session.mjs'
import {
  ANTIGRAVITY_SIGN_IN_REQUIRED, antigravityAuthMethod, antigravityChildEnv, readAntigravityApiKey, writeAntigravityApiKey,
} from './antigravity-auth.mjs'
import { probeAntigravityRuntime } from './antigravity-probe.mjs'
import {
  AGY_EXECUTOR_ERROR, antigravityAcpMode, antigravityPeerTool, antigravityToolFor, antigravityPermissionOutcome, antigravityTurnUsage, startAntigravitySession,
} from './antigravity-session.mjs'

const KEY = 'AQ.example-placeholder-000000000000'
const waitFor = (predicate, timeoutMs = 2000) => new Promise((resolve, reject) => {
  const started = Date.now()
  const timer = setInterval(() => {
    if (predicate()) { clearInterval(timer); resolve() } else if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(new Error('timed out')) }
  }, 5)
})

// In-process ACP agent double with agy 1.5.32's observed shapes.
function fakeAgy({ authRequired = false, prompt = null, setModeDelay = 0, setModeError = null } = {}) {
  const calls = []
  const notes = []
  const promptModes = []
  let currentModeId = 'default'
  let options = null
  const client = {
    alive: false,
    start() { client.alive = true },
    end() { client.alive = false },
    async notify(method, params) { notes.push({ method, params }) },
    async request(method, params) {
      calls.push({ method, params })
      if (method === 'initialize') return {
        protocolVersion: 1,
        authMethods: [{ id: 'oauth-personal' }, { id: 'gemini-api-key' }, { id: 'agent-platform' }],
        agentCapabilities: { promptCapabilities: { image: true }, sessionCapabilities: { resume: {}, close: {} }, mcpCapabilities: { http: true } },
      }
      if (method === 'authenticate') return {}
      if (method === 'session/new' || method === 'session/resume') {
        if (authRequired) throw new Error('Authentication required')
        return {
          sessionId: params.sessionId || 'agy-1',
          models: { currentModelId: 'gemini-4-neon-high', availableModels: [{ modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon' }, { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen' }] },
          modes: { currentModeId, availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'plan' }] },
        }
      }
      if (method === 'session/set_mode') {
        if (setModeDelay) await new Promise((resolve) => setTimeout(resolve, setModeDelay))
        if (setModeError) throw setModeError
        currentModeId = params.modeId
        return {}
      }
      if (method === 'session/prompt') {
        promptModes.push(currentModeId)
        if (prompt) return prompt(options, params)
        options.onNotification('session/update', { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DONE' } } })
        return { stopReason: 'end_turn', _meta: { antigravity: { turnUsage: { inputTokens: 120, outputTokens: 7, thoughtTokens: 3 } } } }
      }
      return {}
    },
  }
  const factory = (opts) => { options = opts; return client }
  return {
    calls, notes, promptModes, factory, client,
    get options() { return options },
    get currentModeId() { return currentModeId },
  }
}

const base = (agy, extra = {}) => ({
  cwd: os.tmpdir(), lazy: true, clientFactory: agy.factory, readApiKey: () => null, loginStatus: () => false,
  env: { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-ant-secret', SUPABASE_SERVICE_KEY: 'svc' },
  ...extra,
})

test('Antigravity is a registered ACP structured runtime for ordinary lanes only', () => {
  const meta = structuredRuntimeMetadata('antigravity')
  assert.equal(meta.command, 'agy')
  assert.equal(meta.protocol, 'acp')
  assert.equal(meta.nativeModelCatalog, true)
  assert.equal(meta.canSteer, false)
  assert.equal(structuredRuntimeForCommand('/Users/x/.local/bin/agy'), 'antigravity')
  assert.equal(structuredRuntimeSupportsFlow('antigravity'), false)
  assert.equal(structuredRuntimeRoleSupported('antigravity', { sliceType: 'review' }), false)
  assert.equal(structuredRuntimeRoleSupported('antigravity', { flowRole: 'builder' }), false)
  assert.equal(structuredRuntimeRoleSupported('antigravity', { sliceType: 'feature' }), true)
  assert.equal(runtimeSupportsCapability('antigravity', 'terminal_interrupt'), true)
  assert.throws(() => startStructuredSession('antigravity', { sliceType: 'review', lazy: true }), /Antigravity runtime selection rejected: structural_role_unsupported/)
})

test('the agy child never inherits host secrets; only the stored Gemini key is added', () => {
  const env = { PATH: '/usr/bin', HOME: '/h', ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'b', SUPABASE_SERVICE_KEY: 'c', GEMINI_API_KEY: 'host-ambient', GITHUB_TOKEN: 'd' }
  const without = antigravityChildEnv(env)
  assert.deepEqual(Object.keys(without).sort(), ['HOME', 'PATH'])
  assert.equal(without.ANTHROPIC_API_KEY, undefined)
  assert.equal(without.GEMINI_API_KEY, undefined)
  assert.equal(without.GITHUB_TOKEN, undefined)
  assert.equal(antigravityChildEnv(env, KEY).GEMINI_API_KEY, KEY)
  assert.equal(antigravityAuthMethod({ authMethods: [{ id: 'gemini-api-key' }], apiKey: KEY }), 'gemini-api-key')
  assert.equal(antigravityAuthMethod({ authMethods: [{ id: 'gemini-api-key' }], apiKey: null }), null)
  // The bridge never starts agy's interactive Google sign-in without a confirmed login.
  assert.equal(antigravityAuthMethod({ authMethods: [{ id: 'oauth-personal' }], apiKey: KEY }), null)
  // A confirmed host login wins over the stored key.
  assert.equal(antigravityAuthMethod({ authMethods: [{ id: 'oauth-personal' }, { id: 'gemini-api-key' }], apiKey: KEY, signedIn: true }), 'oauth-personal')
})

test('the stored key is 0600, malformed files are ignored', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-key-'))
  const env = { TP_PAIR_ROOT: dir }
  assert.equal(readAntigravityApiKey({ env }), null)
  const file = writeAntigravityApiKey(`  ${KEY}\n`, { env })
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(readAntigravityApiKey({ env }), KEY)
  fs.writeFileSync(file, 'not a key at all\n')
  assert.equal(readAntigravityApiKey({ env }), null)
  assert.throws(() => writeAntigravityApiKey('x', { env }), /does not look like/)
})

test('probe requires an exact version from agy --version', () => {
  assert.deepEqual(probeAntigravityRuntime({ command: 'x', execFile: () => '1.5.32\n' }).version, '1.5.32')
  assert.equal(probeAntigravityRuntime({ command: 'x', execFile: () => 'agy\n' }).available, false)
  assert.equal(probeAntigravityRuntime({ command: 'x', execFile: () => { throw new Error('ENOENT') } }).available, false)
})

test('pure helpers: modes, permission options, peer tools, usage', () => {
  assert.equal(antigravityAcpMode('plan'), 'plan')
  assert.equal(antigravityAcpMode('bypassPermissions'), 'default')
  assert.equal(antigravityAcpMode('acceptEdits'), 'default')
  const options = [{ optionId: 'a1', kind: 'allow_once' }, { optionId: 'a2', kind: 'allow_always' }, { optionId: 'r', kind: 'reject_once' }]
  assert.deepEqual(antigravityPermissionOutcome('allow', options), { outcome: 'selected', optionId: 'a1' })
  assert.deepEqual(antigravityPermissionOutcome('always', options), { outcome: 'selected', optionId: 'a2' })
  assert.deepEqual(antigravityPermissionOutcome('deny', options), { outcome: 'cancelled' })
  assert.deepEqual(antigravityPermissionOutcome('allow', [{ optionId: 'r', kind: 'reject_once' }]), { outcome: 'cancelled' })
  assert.equal(antigravityPeerTool('mcp__thinkpool__read_terminal'), 'read_terminal')
  assert.equal(antigravityPeerTool('thinkpool/post_to_terminal'), 'post_to_terminal')
  assert.equal(antigravityPeerTool('Write'), null)
  assert.deepEqual(antigravityTurnUsage({ _meta: { antigravity: { turnUsage: { inputTokens: 5, outputTokens: 2 } } } }), { inputTokens: 5, cachedReadTokens: 0, outputTokens: 2, thoughtTokens: 0 })
  assert.equal(antigravityTurnUsage({}), null)
})

test('a turn boots agy with the API key, pins the model, streams and reports usage', async () => {
  const agy = fakeAgy()
  const events = []
  const s = startAntigravitySession(base(agy, { readApiKey: () => KEY, model: 'gemini-4-hydrogen-high', onEvent: (e) => events.push(e) }))
  assert.equal(s.sendTurn('hi'), true)
  await waitFor(() => events.some((e) => e.kind === 'result'))
  const methods = agy.calls.map((c) => c.method)
  assert.deepEqual(methods, ['initialize', 'authenticate', 'session/new', 'session/set_model', 'session/prompt'])
  assert.equal(agy.calls[1].params.methodId, 'gemini-api-key')
  assert.equal(agy.calls[3].params.modelId, 'gemini-4-hydrogen-high')
  assert.equal(agy.options.env.GEMINI_API_KEY, KEY)
  assert.equal(agy.options.env.ANTHROPIC_API_KEY, undefined)
  const models = events.find((e) => e.kind === 'models')
  assert.deepEqual(models.models.map((m) => m.value), ['gemini-4-neon-high', 'gemini-4-hydrogen-high'])
  assert.equal(models.model, 'gemini-4-hydrogen-high')
  const result = events.find((e) => e.kind === 'result')
  assert.equal(result.subtype, 'success')
  assert.equal(result.usage.input_tokens, 120)
  assert.equal(result.usage.output_tokens, 10)
  assert.equal(s.sessionId, 'agy-1')
  assert.equal(s.turnActive, false)
  // agy cannot steer: a second turn while busy is refused so the room queues it.
  s.end()
})

test('without a key or login the lane fails with the sign-in instruction and never calls authenticate', async () => {
  const agy = fakeAgy({ authRequired: true })
  const events = []
  const s = startAntigravitySession(base(agy, { onEvent: (e) => events.push(e) }))
  s.sendTurn('hi')
  await waitFor(() => events.some((e) => e.kind === 'error'))
  assert.equal(agy.calls.some((c) => c.method === 'authenticate'), false)
  const errors = events.filter((e) => e.kind === 'error').map((e) => e.message).join('\n')
  assert.match(errors, new RegExp(ANTIGRAVITY_SIGN_IN_REQUIRED.slice(0, 40).replace(/[.*+?^${}()|[\]\\`]/g, '\\$&')))
  s.end()
})

test('permission requests follow the bridge mode policy', async () => {
  let decisionAsked = 0
  const outcomes = []
  const agy = fakeAgy({
    prompt: async (opts, params) => {
      const ask = (toolCall) => opts.onRequest('session/request_permission', { sessionId: params.sessionId, toolCall, options: [{ optionId: 'ok', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }] }, outcomes.length)
      outcomes.push(await ask({ toolCallId: 't1', kind: 'edit', title: 'Write a.txt', rawInput: { path: 'a.txt' }, content: [{ type: 'diff', path: 'a.txt', oldText: '', newText: 'x' }] }))
      outcomes.push(await ask({ toolCallId: 't2', title: 'mcp__thinkpool__read_terminal', rawInput: {} }))
      return { stopReason: 'end_turn' }
    },
  })
  const events = []
  const s = startAntigravitySession(base(agy, { mode: 'default', onEvent: (e) => events.push(e), requestPermission: async () => { decisionAsked++; return 'deny' } }))
  s.sendTurn('go')
  await waitFor(() => events.some((e) => e.kind === 'result'))
  assert.equal(decisionAsked, 1, 'the write raised exactly one room card; the room read did not')
  assert.deepEqual(outcomes[0], { outcome: { outcome: 'cancelled' } })
  assert.deepEqual(outcomes[1], { outcome: { outcome: 'selected', optionId: 'ok' } })
  s.end()

  // Plan: agy switches to its native plan mode and every write is refused without a card.
  outcomes.length = 0
  const planAgy = fakeAgy({ prompt: async (opts, params) => {
    outcomes.push(await opts.onRequest('session/request_permission', { sessionId: params.sessionId, toolCall: { toolCallId: 'p1', kind: 'edit', title: 'Write b.txt', rawInput: { path: 'b.txt' } }, options: [{ optionId: 'ok', kind: 'allow_once' }] }, 9))
    return { stopReason: 'end_turn' }
  } })
  const planEvents = []
  let planAsked = 0
  const p = startAntigravitySession(base(planAgy, { mode: 'plan', onEvent: (e) => planEvents.push(e), requestPermission: async () => { planAsked++; return 'allow' } }))
  p.sendTurn('plan it')
  await waitFor(() => planEvents.some((e) => e.kind === 'result'))
  assert.equal(planAgy.calls.find((c) => c.method === 'session/set_mode')?.params.modeId, 'plan')
  assert.equal(planAsked, 0)
  assert.deepEqual(outcomes[0], { outcome: { outcome: 'cancelled' } })
  p.end()
})

test('switching to bypassPermissions during an active turn auto-allows the rest of the turn without a card', async () => {
  let asked = 0
  let session = null
  const outcomes = []
  const agy = fakeAgy({
    prompt: async (opts, params) => {
      const ask = (toolCallId) => opts.onRequest('session/request_permission', {
        sessionId: params.sessionId,
        toolCall: { toolCallId, kind: 'execute', title: 'Echo', rawInput: { CommandLine: 'echo hi' } },
        options: [{ optionId: 'ok', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
      }, outcomes.length)
      outcomes.push(await ask('t1'))
      outcomes.push(await ask('t2'))
      return { stopReason: 'end_turn' }
    },
  })
  const events = []
  session = startAntigravitySession(base(agy, {
    mode: 'default',
    onEvent: (e) => events.push(e),
    requestPermission: async () => {
      asked++
      if (asked === 1) {
        assert.equal(session.turnActive, true)
        assert.equal(session.setMode('bypassPermissions'), true)
      }
      return 'deny'
    },
  }))
  session.sendTurn('go')
  await waitFor(() => events.some((e) => e.kind === 'result'))
  assert.equal(asked, 1, 'the card already raised was answered once; the next request was auto-allowed')
  assert.deepEqual(outcomes[0], { outcome: { outcome: 'cancelled' } })
  assert.deepEqual(outcomes[1], { outcome: { outcome: 'selected', optionId: 'ok' } })
  assert.ok(events.some((e) => e.kind === 'mode' && e.mode === 'bypassPermissions'))
  session.end()
})

test('plan mode chosen mid-turn is applied to agy after the turn ends', async () => {
  let release
  const agy = fakeAgy({ prompt: () => new Promise((resolve) => { release = () => resolve({ stopReason: 'end_turn' }) }) })
  const events = []
  const s = startAntigravitySession(base(agy, { onEvent: (e) => events.push(e) }))
  s.sendTurn('go')
  await waitFor(() => agy.calls.some((c) => c.method === 'session/prompt'))
  assert.equal(s.setMode('plan'), true)
  assert.equal(agy.calls.some((c) => c.method === 'session/set_mode'), false)
  release()
  await waitFor(() => events.some((e) => e.kind === 'result'))
  await waitFor(() => agy.calls.some((c) => c.method === 'session/set_mode'))
  assert.equal(agy.calls.find((c) => c.method === 'session/set_mode').params.modeId, 'plan')
  s.end()
})

test('rapid idle plan → default switches drain both set_mode calls before the prompt', async () => {
  const agy = fakeAgy({ setModeDelay: 20 })
  const events = []
  const s = startAntigravitySession(base(agy, { onEvent: (e) => events.push(e) }))
  s.warm()
  await waitFor(() => events.some((e) => e.kind === 'capabilities'))
  assert.equal(s.setMode('plan'), true)
  assert.equal(s.setMode('default'), true)
  assert.equal(s.sendTurn('y'), true)
  await waitFor(() => events.some((e) => e.kind === 'result'))
  const seq = agy.calls
    .filter((c) => c.method === 'session/set_mode' || c.method === 'session/prompt')
    .map((c) => (c.method === 'session/set_mode' ? `set_mode:${c.params.modeId}` : 'prompt'))
  assert.deepEqual(seq, ['set_mode:plan', 'set_mode:default', 'prompt'])
  assert.deepEqual(agy.promptModes, ['default'])
  assert.equal(agy.currentModeId, 'default')
  s.end()
})

test('a mode switch during boot set_mode settles before the first prompt', async () => {
  const agy = fakeAgy({ setModeDelay: 60 })
  const events = []
  const s = startAntigravitySession(base(agy, { mode: 'plan', onEvent: (e) => events.push(e) }))
  s.warm()
  await waitFor(() => agy.calls.some((c) => c.method === 'session/set_mode' && c.params.modeId === 'plan'))
  assert.equal(s.setMode('bypassPermissions'), true)
  assert.equal(s.sendTurn('y'), true)
  await waitFor(() => events.some((e) => e.kind === 'result'))
  const seq = agy.calls
    .filter((c) => c.method === 'session/set_mode' || c.method === 'session/prompt')
    .map((c) => (c.method === 'session/set_mode' ? `set_mode:${c.params.modeId}` : 'prompt'))
  assert.deepEqual(seq, ['set_mode:plan', 'set_mode:default', 'prompt'])
  assert.deepEqual(agy.promptModes, ['default'])
  s.end()
})

test('plan → bypass mid-turn after abort syncs agy before the next prompt', async () => {
  let releaseFirst
  let promptCount = 0
  const agy = fakeAgy({
    prompt: () => {
      promptCount += 1
      if (promptCount === 1) return new Promise((resolve) => { releaseFirst = () => resolve({ stopReason: 'cancelled' }) })
      return { stopReason: 'end_turn' }
    },
  })
  const events = []
  const s = startAntigravitySession(base(agy, { mode: 'plan', onEvent: (e) => events.push(e) }))
  s.warm()
  await waitFor(() => events.some((e) => e.kind === 'capabilities'))
  assert.equal(s.sendTurn('first'), true)
  await waitFor(() => agy.calls.some((c) => c.method === 'session/prompt'))
  assert.equal(s.setMode('bypassPermissions'), true)
  const aborting = s.abort()
  assert.equal(s.sendTurn('second'), true)
  releaseFirst()
  await aborting
  await waitFor(() => agy.promptModes.length === 2)
  const seq = agy.calls
    .filter((c) => c.method === 'session/set_mode' || c.method === 'session/prompt')
    .map((c) => (c.method === 'session/set_mode' ? `set_mode:${c.params.modeId}` : 'prompt'))
  assert.deepEqual(seq, ['set_mode:plan', 'prompt', 'set_mode:default', 'prompt'])
  assert.deepEqual(agy.promptModes, ['plan', 'default'])
  s.end()
})

test('a failed set_mode surfaces the error and does not run the turn in the wrong native mode', async () => {
  const agy = fakeAgy({ setModeError: new Error('mode denied') })
  const events = []
  const s = startAntigravitySession(base(agy, { onEvent: (e) => events.push(e) }))
  s.warm()
  await waitFor(() => events.some((e) => e.kind === 'capabilities'))
  assert.equal(s.setMode('plan'), true)
  assert.equal(s.sendTurn('y'), true)
  await waitFor(() => events.some((e) => e.kind === 'error' && /turn failed: Antigravity mode switch failed/i.test(e.message || '')))
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(agy.calls.some((c) => c.method === 'session/prompt'), false)
  assert.ok(events.some((e) => e.kind === 'error' && /Antigravity mode switch failed/.test(e.message || '')))
  assert.equal(s.turnActive, false)
  s.end()
})

test('all real Antigravity model ids stay byte-identical through set_model and announce', async () => {
  const ids = [
    'gemini-helium-high', 'gemini-helium-xhigh', 'gemini-helium-medium', 'gemini-helium-low',
    'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low',
  ]
  const agy = fakeAgy()
  const events = []
  const s = startAntigravitySession(base(agy, { onEvent: (e) => events.push(e) }))
  s.warm()
  await waitFor(() => events.some((e) => e.kind === 'capabilities'))
  for (const id of ids) {
    const before = events.filter((e) => e.kind === 'model-switch').length
    assert.equal(s.setModel(id), true, id)
    await waitFor(() => events.filter((e) => e.kind === 'model-switch').length > before)
    const evt = events.filter((e) => e.kind === 'model-switch').at(-1)
    assert.deepEqual(evt, { kind: 'model-switch', status: 'success', model: id, requested: id })
    assert.equal(agy.calls.filter((c) => c.method === 'session/set_model').at(-1).params.modelId, id)
  }
  s.end()
})

test('model switch is acknowledged by agy before the room is told; abort sends session/cancel', async () => {
  let release
  const agy = fakeAgy({ prompt: () => new Promise((resolve) => { release = () => resolve({ stopReason: 'cancelled' }) }) })
  const events = []
  const s = startAntigravitySession(base(agy, { onEvent: (e) => events.push(e) }))
  s.warm()
  await waitFor(() => events.some((e) => e.kind === 'capabilities'))
  assert.equal(s.setModel('gemini-4-hydrogen-high'), true)
  await waitFor(() => events.some((e) => e.kind === 'model-switch'))
  assert.deepEqual(events.find((e) => e.kind === 'model-switch'), { kind: 'model-switch', status: 'success', model: 'gemini-4-hydrogen-high', requested: 'gemini-4-hydrogen-high' })
  assert.equal(s.sendTurn('long'), true)
  await waitFor(() => agy.calls.some((c) => c.method === 'session/prompt'))
  assert.equal(s.sendTurn('second'), false)
  const aborting = s.abort()
  release()
  await aborting
  assert.equal(agy.notes[0].method, 'session/cancel')
  assert.equal(events.filter((e) => e.kind === 'result').at(-1).subtype, 'aborted')
  s.end()
})

test('an agy executor error (quota 429) ends the turn as an error, not a success', async () => {
  assert.match('\n⚠ agent executor error: generating and executing: Error 429', AGY_EXECUTOR_ERROR)
  const agy = fakeAgy({ prompt: (opts, params) => {
    opts.onNotification('session/update', { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n⚠ agent executor error: generating and executing: Error 429, Message: You exceeded your current quota' } } })
    return { stopReason: 'end_turn' }
  } })
  const events = []
  const s = startAntigravitySession(base(agy, { onEvent: (e) => events.push(e) }))
  s.sendTurn('hi')
  await waitFor(() => events.some((e) => e.kind === 'result'))
  assert.equal(events.find((e) => e.kind === 'result').subtype, 'error_during_execution')
  s.end()
})

test('a confirmed agy login is used first and the stored key is then not passed to agy', async () => {
  const agy = fakeAgy()
  const events = []
  const s = startAntigravitySession(base(agy, { readApiKey: () => KEY, loginStatus: () => true, onEvent: (e) => events.push(e) }))
  s.sendTurn('hi')
  await waitFor(() => events.some((e) => e.kind === 'result'))
  assert.equal(agy.calls.find((c) => c.method === 'authenticate').params.methodId, 'oauth-personal')
  assert.equal(agy.options.env.GEMINI_API_KEY, undefined)
  s.end()
})

test('agy tool shapes (observed live 2026-12-16) map to canonical names', () => {
  // Room tools arrive through agy's generic MCP tool as a shell-kind call.
  assert.deepEqual(
    antigravityToolFor({ kind: 'execute', title: 'MCP Tool read_terminal', rawInput: { ServerName: 'thinkpool', ToolName: 'read_terminal', Arguments: { terminal: 'T1' } } }),
    { name: 'mcp__thinkpool__read_terminal', input: { terminal: 'T1' } },
  )
  assert.equal(antigravityPeerTool(antigravityToolFor({ kind: 'execute', rawInput: { ServerName: 'thinkpool', ToolName: 'post_to_terminal', Arguments: {} } }).name), 'post_to_terminal')
  // Shell commands carry CommandLine: the guard and autoAllow must see it.
  const shell = antigravityToolFor({ kind: 'execute', title: 'Echo agy-ok', rawInput: { CommandLine: 'rm -rf /', WaitMsBeforeAsync: 5000 } })
  assert.equal(shell.name, 'Bash')
  assert.equal(shell.input.command, 'rm -rf /')
  assert.equal(antigravityToolFor({ kind: 'read', rawInput: { AbsolutePath: '/w/a.txt' } }).input.file_path, '/w/a.txt')
})

test('a room read through agy MCP is allowed without a card; a shell command needs one', async () => {
  let cards = 0
  const outcomes = []
  const agy = fakeAgy({ prompt: async (opts, params) => {
    const ask = (toolCall) => opts.onRequest('session/request_permission', { sessionId: params.sessionId, toolCall, options: [{ optionId: 'ok', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }] }, outcomes.length)
    outcomes.push(await ask({ toolCallId: 'm1', kind: 'execute', title: 'MCP Tool read_terminal', rawInput: { ServerName: 'thinkpool', ToolName: 'read_terminal', Arguments: {} } }))
    outcomes.push(await ask({ toolCallId: 's1', kind: 'execute', title: 'Echo', rawInput: { CommandLine: 'echo agy-ok' } }))
    return { stopReason: 'end_turn' }
  } })
  const events = []
  const s = startAntigravitySession(base(agy, { onEvent: (e) => events.push(e), requestPermission: async (card) => { cards++; assert.equal(card.input.command, 'echo agy-ok'); return 'deny' } }))
  s.sendTurn('go')
  await waitFor(() => events.some((e) => e.kind === 'result'))
  assert.deepEqual(outcomes[0], { outcome: { outcome: 'selected', optionId: 'ok' } })
  assert.deepEqual(outcomes[1], { outcome: { outcome: 'cancelled' } })
  assert.equal(cards, 1)
  s.end()
})
