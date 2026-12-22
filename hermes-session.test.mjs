import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { HERMES_SUPPORTED_MODES, buildHermesPromptText, hermesChildEnv, startHermesSession } from './hermes-session.mjs'
import { THINKPOOL_CASCADE_RULE, THINKPOOL_RUNTIME_SALIENCE_REMINDER, THINKPOOL_RUNTIME_TURN_REMINDER, THINKPOOL_WORKER_COMPLETION_REMINDER } from './thinkpool-room-prompt.mjs'
import { hermesExactInventory, hermesRequiredMcpTools } from './hermes-policy.mjs'

const fake = fileURLToPath(new URL('./fixtures/fake-acp-server.mjs', import.meta.url))
const waitFor = (predicate, timeoutMs = 3000) => new Promise((resolve, reject) => {
  const started = Date.now()
  const timer = setInterval(() => {
    if (predicate()) { clearInterval(timer); resolve() }
    else if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(new Error('timed out')) }
  }, 10)
})

test('Hermes keeps normal turns compact, refreshes on recovery, and routes relevant work', () => {
  const first = buildHermesPromptText({
    text: 'Build it.', firstTurn: true,
    terminalRolePrompt: 'TOP LEVEL ROLE', rolePrompt: 'CUSTOM ROLE', roomContext: 'ROOM NOW',
  })
  assert.equal(first, `TOP LEVEL ROLE\n\n${THINKPOOL_RUNTIME_TURN_REMINDER}\n\nCUSTOM ROLE\n\nROOM NOW\n\nBuild it.`)
  assert.ok(first.includes(THINKPOOL_CASCADE_RULE))
  const later = buildHermesPromptText({ text: 'Revise it.', roomContext: 'ROOM LATER', promptIndex: 1 })
  assert.equal(later, `${THINKPOOL_RUNTIME_SALIENCE_REMINDER}\n\nROOM LATER\n\nRevise it.`)
  assert.doesNotMatch(later, /without waiting for the people to know a tool name, magic word, or workflow/)

  const visual = buildHermesPromptText({ text: 'Revise the mobile UI.', roomContext: 'ROOM LATER', promptIndex: 2 })
  assert.match(visual, /visual-proof:/)
  assert.match(visual, /DESIGN ROUTE:/)

  const cascade = buildHermesPromptText({ text: 'Cascade this with tiered workers.', roomContext: 'ROOM LATER', promptIndex: 3 })
  assert.ok(cascade.includes(THINKPOOL_CASCADE_RULE))

  const laterStillCompact = buildHermesPromptText({ text: 'Continue.', roomContext: 'ROOM LATER', promptIndex: 5 })
  assert.equal(laterStillCompact, `${THINKPOOL_RUNTIME_SALIENCE_REMINDER}\n\nROOM LATER\n\nContinue.`)
  const recovery = buildHermesPromptText({ text: 'Continue.', roomContext: 'ROOM LATER', promptIndex: 5, forceFullReminder: true })
  assert.match(recovery, /without waiting for the people to know a tool name, magic word, or workflow/)
  assert.match(recovery, /Honor explicit steering such as single-lane, do not contact another room/)
  assert.match(recovery, /do not also surface duplicate inline PNGs/)
})

test('Hermes uses trusted turn provenance instead of matching completion text', () => {
  const text = '[thinkpool worker completion signal]\nOne lane finished.'
  const internal = buildHermesPromptText({
    text,
    terminalRolePrompt: 'FULL TERMINAL ROLE',
    rolePrompt: 'FULL ROLE CONTRACT',
    roomContext: 'ROOM NOW',
    promptIndex: 3,
    forceFullReminder: true,
    turnCause: 'worker_completion',
  })
  assert.equal(internal, `${THINKPOOL_WORKER_COMPLETION_REMINDER}\n\nROOM NOW\n\n${text}`)
  assert.doesNotMatch(internal, /FULL TERMINAL ROLE|FULL ROLE CONTRACT|work-routing:/)

  const pasted = buildHermesPromptText({ text, roomContext: 'ROOM NOW', promptIndex: 3 })
  assert.match(pasted, /work-routing:/)
})

test('Hermes child environment excludes bridge and provider credentials', () => {
  assert.deepEqual(hermesChildEnv({
    PATH: '/safe/bin', HOME: '/safe/home', TP_ACCESS_TOKEN: 'room-secret',
    OPENAI_API_KEY: 'provider-secret', AWS_SECRET_ACCESS_KEY: 'aws-secret',
    PUBLIC_SETTING: 'visible',
  }), { PATH: '/safe/bin', HOME: '/safe/home', PUBLIC_SETTING: 'visible' })
})

test('Hermes fails closed when ACP negotiates an unsupported protocol version', async () => {
  let createdSession = false
  class MismatchClient {
    constructor() { this.alive = false }
    start() { this.alive = true }
    async request(method) {
      if (method === 'initialize') return { protocolVersion: 2, agentCapabilities: {} }
      if (method === 'session/new') createdSession = true
      return {}
    }
    end() { this.alive = false }
  }
  const events = []
  const session = startHermesSession({ cwd: process.cwd(), lazy: true, clientFactory: () => new MismatchClient(), onEvent: (event) => events.push(event) })
  session.sendTurn('must not run')
  await waitFor(() => events.some((event) => event.kind === 'error'))
  assert.match(events.find((event) => event.kind === 'error').message, /Unsupported Hermes ACP protocol 2/)
  assert.equal(createdSession, false)
  session.end()
})

test('restricted Hermes roles fail closed when final ACP inventory retains a forbidden tool', async () => {
  class InventoryClient {
    constructor(options) { this.options = options; this.alive = false }
    start() { this.alive = true }
    async request(method, params) {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} }
      if (method === 'session/new') return { sessionId: 'inventory-session', models: { currentModelId: 'm', availableModels: [] }, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } }
      if (method === 'session/prompt' && params.prompt?.[0]?.text === '/tools') {
        this.options.onNotification('session/update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'read_file search_files mcp__thinkpool__read_review_file mcp__thinkpool__run_review_check terminal' } } })
        return { stopReason: 'end_turn' }
      }
      return { stopReason: 'end_turn' }
    }
    end() { this.alive = false }
  }
  const events = []
  const session = startHermesSession({
    cwd: process.cwd(), lazy: true, hermesRole: 'manual-review', requiredMcpTools: ['run_review_check', 'read_review_file'],
    clientFactory: (options) => new InventoryClient(options), onEvent: (event) => events.push(event),
  })
  session.sendTurn('must not infer')
  await waitFor(() => events.some((event) => event.kind === 'error'))
  assert.match(events.find((event) => event.kind === 'error').message, /forbidden terminal/)
  session.end()
})

test('ordinary Hermes /tools accepts absent optional browser tools but requires essentials and rejects forbidden builtins', async () => {
  const essentials = 'terminal process read_file write_file patch search_files'
  const requiredMcpTools = hermesRequiredMcpTools('ordinary')
  const peerInventory = requiredMcpTools.map((name) => `mcp__thinkpool__${name}`).join(' ')
  class InventoryClient {
    constructor(options, inventory) { this.options = options; this.inventory = inventory; this.alive = false }
    start() { this.alive = true }
    async request(method, params) {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} }
      if (method === 'session/new') return { sessionId: 'ordinary-inventory', models: { currentModelId: 'm', availableModels: [] }, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } }
      if (method === 'session/prompt' && params.prompt?.[0]?.text === '/tools') {
        this.options.onNotification('session/update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: this.inventory } } })
      }
      return { stopReason: 'end_turn' }
    }
    end() { this.alive = false }
  }
  const run = async (inventory) => {
    const events = []
    const session = startHermesSession({
      cwd: process.cwd(), lazy: true, hermesRole: 'ordinary', requiredMcpTools,
      clientFactory: (options) => new InventoryClient(options, inventory), onEvent: (event) => events.push(event),
    })
    session.sendTurn('must not infer')
    await waitFor(() => events.some((event) => event.kind === 'error') || events.some((event) => event.kind === 'result'))
    session.end()
    return events
  }
  const passing = await run(`${essentials} ${peerInventory}`)
  assert.equal(passing.some((event) => event.kind === 'error'), false)
  assert.equal(passing.some((event) => event.kind === 'result'), true)
  for (const missing of essentials.split(' ')) {
    const events = await run(`${essentials.replace(missing, '')} ${peerInventory}`)
    assert.match(events.find((event) => event.kind === 'error').message, new RegExp(`missing ${missing}`))
  }
  for (const forbidden of ['delegate_task', 'session_search']) {
    const events = await run(`${essentials} ${peerInventory} ${forbidden}`)
    assert.match(events.find((event) => event.kind === 'error').message, new RegExp(`forbidden ${forbidden}`))
  }
})

test('Hermes session streams tools, permissions, usage and a completed turn', async () => {
  const events = []
  const permissions = []
  let activeAtBoundary = null
  let session
  session = startHermesSession({
    cwd: process.cwd(), command: process.execPath, args: [fake], lazy: true,
    env: { ...process.env, NOUS_TEST_SECRET: 'must-not-leak' },
    onEvent: (event) => {
      events.push(event)
      if (event.kind === 'result') activeAtBoundary = session.turnActive
    },
    requestPermission: async (request) => { permissions.push(request); return 'allow' },
  })
  assert.equal(session.sendTurn('permission'), true)
  await waitFor(() => events.some((event) => event.kind === 'result'))
  assert.match(session.sessionId, /^fake-/)
  assert.equal(session.canSteer, true)
  assert.equal(permissions[0].toolName, 'Bash')
  assert.ok(events.some((event) => event.kind === 'assistant_stream' && event.text === 'hello world'))
  assert.ok(events.some((event) => event.kind === 'tool_result'))
  assert.ok(events.some((event) => event.kind === 'usage'))
  assert.doesNotMatch(JSON.stringify(events), /must-not-leak/)
  assert.equal(activeAtBoundary, false, 'Hermes completion publishes the falling busy edge with its result')
  session.end()
})

test('Hermes session cancels an active prompt', async () => {
  const events = []
  let activeAtBoundary = null
  let session
  session = startHermesSession({
    cwd: process.cwd(), command: process.execPath, args: [fake], lazy: true,
    onEvent: (event) => {
      events.push(event)
      if (event.kind === 'result') activeAtBoundary = session.turnActive
    },
  })
  session.sendTurn('wait')
  await waitFor(() => events.some((event) => event.kind === 'assistant' && event.blocks?.some((block) => block.id === 'wait-tool')))
  await session.abort()
  assert.deepEqual(events.filter((event) => event.kind === 'result').map((event) => event.subtype), ['aborted'])
  assert.match(events.find((event) => event.kind === 'tool_result').content[0].text, /cancelled/)
  assert.equal(session.turnActive, false)
  assert.equal(activeAtBoundary, false, 'Hermes cancellation publishes the falling busy edge with its result')
  session.end()
})

test('Hermes cancellation owns one aborted boundary when 0.18.2 rejects its cancelled prompt response', async () => {
  const events = []
  const session = startHermesSession({
    cwd: process.cwd(), command: process.execPath, args: [fake], lazy: true,
    env: { ...process.env, FAKE_ACP_CANCEL_ERROR: '1' }, onEvent: (event) => events.push(event),
  })
  session.sendTurn('wait')
  await waitFor(() => events.some((event) => event.kind === 'assistant' && event.blocks?.some((block) => block.id === 'wait-tool')))
  await session.abort()
  await waitFor(() => events.filter((event) => event.kind === 'system').length >= 2)
  assert.deepEqual(events.filter((event) => event.kind === 'result').map((event) => event.subtype), ['aborted'])
  assert.equal(events.some((event) => event.kind === 'error'), false)
  assert.equal(session.turnActive, false)
  session.sendTurn('recovered')
  await waitFor(() => events.filter((event) => event.kind === 'result').length === 2)
  assert.deepEqual(events.filter((event) => event.kind === 'result').map((event) => event.subtype), ['aborted', 'success'])
  assert.equal(events.some((event) => event.kind === 'error'), false)
  session.end()
})

test('closing an interrupted Hermes lane never restarts its ACP process', async () => {
  const events = []
  const session = startHermesSession({
    cwd: process.cwd(), command: process.execPath, args: [fake], lazy: true,
    env: { ...process.env, FAKE_ACP_CANCEL_ERROR: '1' }, onEvent: (event) => events.push(event),
  })
  session.sendTurn('wait')
  await waitFor(() => session.turnActive)
  const systemsBeforeClose = events.filter((event) => event.kind === 'system').length
  session.abort()
  session.end()
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(events.filter((event) => event.kind === 'system').length, systemsBeforeClose)
  assert.equal(events.some((event) => event.kind === 'error'), false)
})

test('Hermes session steers an active turn without replacing its prompt lifecycle', async () => {
  const events = []
  const session = startHermesSession({ cwd: process.cwd(), command: process.execPath, args: [fake], lazy: true, onEvent: (event) => events.push(event) })
  session.sendTurn('wait')
  await waitFor(() => session.turnActive)
  assert.equal(session.sendTurn('new direction'), true)
  await waitFor(() => events.some((event) => event.kind === 'assistant_stream' && /steered/.test(event.text)))
  assert.equal(session.turnActive, true)
  session.abort()
  await waitFor(() => events.some((event) => event.kind === 'result'))
  session.end()
})

test('Hermes owns explicit /queue FIFO boundaries while ordinary busy text remains a native steer', async () => {
  const requests = []
  const queuedStarts = []
  let finishFirst
  class QueueClient {
    constructor() { this.alive = false }
    start() { this.alive = true }
    async request(method, params) {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} }
      if (method === 'session/new') return { sessionId: 'queue-session', models: { currentModelId: 'm', availableModels: [] }, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } }
      if (method === 'session/set_config_option') return {}
      if (method === 'session/prompt') {
        const text = params.prompt?.[0]?.text || ''
        requests.push(text)
        if (text.includes('first prompt')) return new Promise((resolve) => { finishFirst = () => resolve({ stopReason: 'end_turn' }) })
        return { stopReason: 'end_turn' }
      }
      return {}
    }
    notify() { return Promise.resolve() }
    end() { this.alive = false }
  }
  const events = []
  let session
  let injectedAtFirstResult = false
  session = startHermesSession({
    cwd: process.cwd(), lazy: true, clientFactory: () => new QueueClient(),
    onEvent: (event) => {
      events.push(event)
      if (event.kind === 'result' && !injectedAtFirstResult) {
        injectedAtFirstResult = true
        assert.equal(session.sendTurn('direct turn from result callback', { marker: 'callback' }), true)
      }
    },
    onTurnStart: (options) => queuedStarts.push(options.marker),
  })
  session.sendTurn('first prompt')
  await waitFor(() => typeof finishFirst === 'function')
  assert.equal(session.sendTurn('/queue second prompt', { marker: 'second' }), true)
  assert.equal(session.sendTurn('/queue third prompt', { marker: 'third' }), true)
  assert.equal(session.sendTurn('ordinary busy text'), true)
  finishFirst()
  await waitFor(() => events.filter((event) => event.kind === 'result').length === 4)
  assert.equal(requests[1], '/steer ordinary busy text')
  assert.equal(requests[2].endsWith('second prompt'), true)
  assert.equal(requests[3].endsWith('third prompt'), true)
  assert.equal(requests[4].endsWith('direct turn from result callback'), true, 'a result-callback turn stays behind the existing FIFO')
  assert.deepEqual(queuedStarts, ['second', 'third', 'callback'], 'each internally promoted turn exposes an exact lifecycle boundary')
  assert.equal(events.filter((event) => event.kind === 'result').length, 4, 'each queued or callback prompt gets its own result boundary')
  session.end()
})

test('Hermes applies reasoning effort through the ACP session config option', async () => {
  const requests = []
  class EffortClient {
    constructor() { this.alive = false }
    start() { this.alive = true }
    async request(method, params) {
      requests.push({ method, params })
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} }
      if (method === 'session/new') return { sessionId: 'effort-session', models: { currentModelId: 'm', availableModels: [] }, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } }
      if (method === 'session/prompt') return { stopReason: 'end_turn' }
      return {}
    }
    end() { this.alive = false }
  }
  const events = []
  const session = startHermesSession({ cwd: process.cwd(), lazy: true, clientFactory: () => new EffortClient(), onEvent: (event) => events.push(event) })
  session.warm()
  await waitFor(() => session.started)
  assert.equal(session.setEffort('xhigh'), true)
  await waitFor(() => events.some((event) => event.kind === 'effort'))
  assert.equal(events.find((event) => event.kind === 'effort')?.level, 'xhigh')
  assert.equal(session.effort, 'xhigh')
  assert.equal(session.setEffort('minimal'), true)
  await waitFor(() => events.some((event) => event.kind === 'effort' && event.level === 'minimal'))
  assert.equal(session.setEffort('ultra'), true)
  await waitFor(() => events.some((event) => event.kind === 'effort' && event.level === 'ultra'))
  assert.equal(session.effort, 'ultra')
  assert.deepEqual(requests.filter((item) => item.method === 'session/set_config_option').map((item) => item.params), [
    { sessionId: 'effort-session', configId: 'thinkpool_reasoning_effort', value: 'high' },
    { sessionId: 'effort-session', configId: 'thinkpool_reasoning_effort', value: 'xhigh' },
    { sessionId: 'effort-session', configId: 'thinkpool_reasoning_effort', value: 'minimal' },
    { sessionId: 'effort-session', configId: 'thinkpool_reasoning_effort', value: 'ultra' },
  ])
  session.end()
})

test('Hermes parking retires ACP and resumes the same native session on follow-up', async () => {
  const events = []
  const requests = []
  const clients = []
  class ParkingClient {
    constructor(options) { this.options = options; this.alive = false; this.id = clients.length + 1; clients.push(this) }
    start() { this.alive = true }
    async request(method, params) {
      requests.push({ client: this.id, method, params })
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } }
      if (method === 'session/new') return { sessionId: 'hermes-park-session', models: { currentModelId: 'm', availableModels: [] }, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } }
      if (method === 'session/resume') return { sessionId: params.sessionId, models: { currentModelId: 'm', availableModels: [] }, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } }
      if (method === 'session/prompt') return { stopReason: 'end_turn' }
      return {}
    }
    end() { this.alive = false }
  }
  const session = startHermesSession({
    cwd: process.cwd(), lazy: true,
    clientFactory: (options) => new ParkingClient(options),
    onEvent: (event) => events.push(event),
  })
  try {
    session.sendTurn('first worker turn')
    await waitFor(() => events.filter((event) => event.kind === 'result').length === 1)
    assert.equal(await session.park(), true)
    assert.equal(session.started, false)
    assert.equal(clients[0].alive, false)

    session.sendTurn('follow-up worker turn')
    await waitFor(() => events.filter((event) => event.kind === 'result').length === 2)
    assert.equal(clients.length, 2)
    assert.ok(requests.some((item) => item.client === 2 && item.method === 'session/resume' && item.params.sessionId === 'hermes-park-session'))
  } finally { session.end() }
})

test('Hermes synchronizes confirmed native /reasoning into the bridge effort authority', async () => {
  const configs = []
  let clients = 0
  class ReasoningClient {
    constructor(options) { this.options = options; this.alive = false; this.id = ++clients }
    start() { this.alive = true }
    async request(method, params) {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } }
      if (method === 'session/new' || method === 'session/resume') return { sessionId: 'reasoning-session', models: { currentModelId: 'm', availableModels: [] }, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept_edits' }, { id: 'dont_ask' }] } }
      if (method === 'session/set_config_option') { configs.push({ client: this.id, ...params }); return {} }
      if (method === 'session/set_mode') return {}
      if (method === 'session/prompt') {
        if (params.prompt?.[0]?.text === '/reasoning xhigh') this.options.onNotification('session/update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Session reasoning set to xhigh' } } })
        return { stopReason: 'end_turn' }
      }
      return {}
    }
    end() { this.alive = false }
  }
  const events = []
  const session = startHermesSession({ cwd: process.cwd(), lazy: true, effort: 'high', clientFactory: (options) => new ReasoningClient(options), onEvent: (event) => events.push(event) })
  session.sendTurn('/reasoning xhigh')
  await waitFor(() => events.some((event) => event.kind === 'effort' && event.level === 'xhigh'))
  await waitFor(() => events.some((event) => event.kind === 'result'))
  assert.equal(session.effort, 'xhigh')
  assert.deepEqual(configs, [{ client: 1, sessionId: 'reasoning-session', configId: 'thinkpool_reasoning_effort', value: 'high' }])
  session.end()
})

test('Hermes permission denial returns the ACP cancelled outcome', async () => {
  const events = []
  const session = startHermesSession({
    cwd: process.cwd(), command: process.execPath, args: [fake], lazy: true,
    onEvent: (event) => events.push(event), requestPermission: async () => 'deny',
  })
  session.sendTurn('permission')
  await waitFor(() => events.some((event) => event.kind === 'result'))
  assert.ok(events.some((event) => event.kind === 'assistant_stream' && /permission-denied/.test(event.text)))
  session.end()
})

test('Hermes applies the shared permission matrix before raising ACP room cards', async () => {
  const results = new Map()
  class ModePermissionClient {
    constructor(options) { this.options = options; this.alive = false }
    start() { this.alive = true }
    async request(method, params) {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} }
      if (method === 'session/new') return {
        sessionId: `mode-${results.size}`,
        models: { currentModelId: 'm', availableModels: [] },
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept_edits' }, { id: 'dont_ask' }] },
      }
      if (method === 'session/prompt') {
        if (params.prompt?.some((block) => block.type === 'text' && block.text === '/tools')) {
          this.options.onNotification('session/update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'read_file search_files' } } })
          return { stopReason: 'end_turn' }
        }
        const execute = params.prompt?.some((block) => block.type === 'text' && block.text.includes('execute'))
        results.set(params.sessionId, await this.options.onRequest('session/request_permission', {
          sessionId: params.sessionId,
          toolCall: execute ? {
            toolCallId: `exec-${params.sessionId}`, title: 'Run command', kind: 'execute',
            rawInput: { command: 'echo ok' },
          } : {
            toolCallId: `edit-${params.sessionId}`, title: 'Write /tmp/probe.mjs', kind: 'edit',
            rawInput: { path: '/tmp/probe.mjs', content: 'ok' },
            content: [{ type: 'diff', path: '/tmp/probe.mjs', oldText: '', newText: 'ok' }],
          },
          options: [{ optionId: 'allow_once', kind: 'allow_once', name: 'Allow' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }],
        }, 7))
        return { stopReason: 'end_turn' }
      }
      return {}
    }
    notify() { return Promise.resolve() }
    end() { this.alive = false }
  }

  for (const [mode, expectedCards, expectedOutcome] of [
    ['default', 2, { outcome: { outcome: 'selected', optionId: 'allow_once' } }],
    ['acceptEdits', 1, { outcome: { outcome: 'selected', optionId: 'allow_once' } }],
    ['plan', 0, { outcome: { outcome: 'cancelled' } }],
    ['bypassPermissions', 0, { outcome: { outcome: 'selected', optionId: 'allow_once' } }],
  ]) {
    const events = []
    let cards = 0
    const session = startHermesSession({
      cwd: process.cwd(), mode, lazy: true,
      clientFactory: (options) => new ModePermissionClient(options),
      requestPermission: async () => { cards++; return 'allow' },
      onEvent: (event) => events.push(event),
    })
    session.sendTurn('edit')
    await waitFor(() => events.filter((event) => event.kind === 'result').length === 1)
    session.sendTurn('execute')
    await waitFor(() => events.filter((event) => event.kind === 'result').length === 2)
    assert.equal(cards, expectedCards, `${mode} room-card count`)
    const outcome = [...results.values()].at(-1)
    assert.deepEqual(outcome, expectedOutcome)
    session.end()
  }
})

test('Hermes catastrophic guard remains authoritative in bypass mode', async () => {
  let permissionOutcome = null
  let cards = 0
  class CatastropheClient {
    constructor(options) { this.options = options; this.alive = false }
    start() { this.alive = true }
    async request(method, params) {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} }
      if (method === 'session/new') return { sessionId: 'catastrophe', models: { currentModelId: 'm', availableModels: [] }, modes: { currentModeId: 'dont_ask', availableModes: [{ id: 'dont_ask' }] } }
      if (method === 'session/prompt') {
        permissionOutcome = await this.options.onRequest('session/request_permission', {
          sessionId: params.sessionId,
          toolCall: { toolCallId: 'destroy', title: 'Run command', kind: 'execute', rawInput: { command: 'rm -rf /' } },
          options: [{ optionId: 'allow_once', kind: 'allow_once', name: 'Allow' }],
        }, 99)
        return { stopReason: 'end_turn' }
      }
      return {}
    }
    notify() { return Promise.resolve() }
    end() { this.alive = false }
  }
  const events = []
  const session = startHermesSession({
    cwd: process.cwd(), mode: 'bypassPermissions', lazy: true,
    clientFactory: (options) => new CatastropheClient(options),
    requestPermission: async () => { cards++; return 'allow' },
    onEvent: (event) => events.push(event),
  })
  session.sendTurn('destroy')
  await waitFor(() => events.some((event) => event.kind === 'result'))
  assert.deepEqual(permissionOutcome, { outcome: { outcome: 'cancelled' } })
  assert.equal(cards, 0)
  session.end()
})

test('Hermes always-allow selects by ACP option kind, not a vendor-specific option id', async () => {
  let permissionOutcome = null
  class PermissionClient {
    constructor(options) { this.options = options; this.alive = false }
    start() { this.alive = true }
    async request(method, params) {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} }
      if (method === 'session/new') return { sessionId: 'permission-session', models: { currentModelId: 'm', availableModels: [] }, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } }
      if (method === 'session/prompt') {
        permissionOutcome = await this.options.onRequest('session/request_permission', {
          sessionId: params.sessionId,
          toolCall: { toolCallId: 'tool-x', title: 'Run command', kind: 'execute', rawInput: { command: 'echo safe' } },
          options: [
            { optionId: 'vendor-once', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'vendor-always', kind: 'allow_always', name: 'Always allow' },
          ],
        }, 42)
        return { stopReason: 'end_turn' }
      }
      return {}
    }
    notify() { return Promise.resolve() }
    end() { this.alive = false }
  }
  const events = []
  const session = startHermesSession({
    cwd: process.cwd(), lazy: true, clientFactory: (options) => new PermissionClient(options),
    requestPermission: async () => 'always', onEvent: (event) => events.push(event),
  })
  session.sendTurn('permission')
  await waitFor(() => events.some((event) => event.kind === 'result'))
  assert.deepEqual(permissionOutcome, { outcome: { outcome: 'selected', optionId: 'vendor-always' } })
  session.end()
})

test('Hermes peer permissions match Claude/Codex and preserve cross-room dual consent in bypass', async () => {
  const run = async ({ title, mode = 'default', gate = { ok: true }, spawnedByMe = false }) => {
    let outcome
    let cards = 0
    class PeerPermissionClient {
      constructor(options) { this.options = options; this.alive = false }
      start() { this.alive = true }
      async request(method, params) {
        if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} }
        if (method === 'session/new') return { sessionId: `peer-${title}`, models: { currentModelId: 'm', availableModels: [] }, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } }
        if (method === 'session/prompt') {
          if (params.prompt?.[0]?.text === '/tools') {
            this.options.onNotification('session/update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'read_file search_files' } } })
            return { stopReason: 'end_turn' }
          }
          outcome = await this.options.onRequest('session/request_permission', {
            toolCall: { toolCallId: 'peer-tool', title, rawInput: { terminal: 'abc', session: 'ROOM', text: 'handoff' } },
            options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
          }, 9)
          return { stopReason: 'end_turn' }
        }
        return {}
      }
      notify() { return Promise.resolve() }
      end() { this.alive = false }
    }
    const events = []
    const session = startHermesSession({
      cwd: process.cwd(), mode, lazy: true,
      clientFactory: (options) => new PeerPermissionClient(options),
      crossPostGate: () => gate, crossRoomPostGate: () => gate,
      didSpawnTarget: () => spawnedByMe,
      requestPermission: async () => { cards++; return 'allow' },
      onEvent: (event) => events.push(event),
    })
    session.sendTurn('peer')
    await waitFor(() => events.some((event) => event.kind === 'result'))
    session.end()
    return { outcome, cards }
  }

  for (const title of ['mcp__thinkpool__read_terminal', 'mcp__thinkpool__list_sessions', 'mcp__thinkpool__read_session']) {
    assert.deepEqual(await run({ title, mode: 'plan' }), { outcome: { outcome: { outcome: 'selected', optionId: 'allow_once' } }, cards: 0 })
  }
  assert.deepEqual(await run({ title: 'mcp__thinkpool__request_user_input' }), { outcome: { outcome: { outcome: 'selected', optionId: 'allow_once' } }, cards: 0 })
  assert.equal((await run({ title: 'mcp__thinkpool__post_to_terminal' })).cards, 1)
  assert.equal((await run({ title: 'mcp__thinkpool__post_to_terminal', spawnedByMe: true })).cards, 0)
  assert.equal((await run({ title: 'mcp__thinkpool__post_to_terminal', mode: 'bypassPermissions' })).cards, 0)
  assert.equal((await run({ title: 'mcp__thinkpool__post_to_session', mode: 'bypassPermissions' })).cards, 1)
  assert.deepEqual(await run({ title: 'mcp__thinkpool__post_to_session', mode: 'bypassPermissions', gate: { ok: false } }), { outcome: { outcome: { outcome: 'cancelled' } }, cards: 0 })
})

test('Hermes model and permission-mode switches use native ACP state methods', async () => {
  const requests = []
  class SwitchClient {
    constructor() { this.alive = false }
    start() { this.alive = true }
    async request(method, params) {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} }
      if (method === 'session/new') return {
        sessionId: 'switch-session',
        models: { currentModelId: 'nous:model-a', availableModels: [{ modelId: 'nous:model-a' }, { modelId: 'nous:model-b' }] },
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept_edits' }] },
      }
      if (method === 'session/prompt') return { stopReason: 'end_turn' }
      if (method === 'session/set_model' || method === 'session/set_mode') requests.push({ method, params })
      return {}
    }
    notify() { return Promise.resolve() }
    end() { this.alive = false }
  }
  const events = []
  const session = startHermesSession({ cwd: process.cwd(), lazy: true, clientFactory: () => new SwitchClient(), onEvent: (event) => events.push(event) })
  session.sendTurn('ready')
  await waitFor(() => events.some((event) => event.kind === 'result'))
  assert.equal(session.setModel('nous:model-b'), true)
  assert.equal(session.setMode('acceptEdits'), true)
  await waitFor(() => requests.length === 2)
  assert.deepEqual(requests, [
    { method: 'session/set_model', params: { sessionId: 'switch-session', modelId: 'nous:model-b' } },
    { method: 'session/set_mode', params: { sessionId: 'switch-session', modeId: 'accept_edits' } },
  ])
  await waitFor(() => events.some((event) => event.kind === 'model-switch'))
  assert.deepEqual(events.find((event) => event.kind === 'model-switch'), {
    kind: 'model-switch', status: 'success', model: 'nous:model-b', requested: 'nous:model-b',
  })
  session.end()
})

test('Hermes Plan mode recreates a read-only ACP process and resumes the same native session', async () => {
  const events = []
  const requests = []
  let clients = 0
  class PlanClient {
    constructor(options) { this.options = options; this.alive = false; this.id = ++clients }
    start() { this.alive = true }
    async request(method, params) {
      requests.push({ client: this.id, method, params })
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } }
      if (method === 'session/new') return {
        sessionId: 'same-native-session', models: { currentModelId: 'm', availableModels: [] },
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept_edits' }, { id: 'dont_ask' }] },
      }
      if (method === 'session/resume') return {
        sessionId: params.sessionId, models: { currentModelId: 'm', availableModels: [] },
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept_edits' }, { id: 'dont_ask' }] },
      }
      if (method === 'session/prompt') {
        if (params.prompt?.some((block) => block.type === 'text' && block.text === '/tools')) {
          this.options.onNotification('session/update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'read_file search_files' } } })
        }
        return { stopReason: 'end_turn' }
      }
      return {}
    }
    notify() { return Promise.resolve() }
    end() { this.alive = false }
  }
  const session = startHermesSession({ cwd: process.cwd(), lazy: true, clientFactory: (options) => new PlanClient(options), onEvent: (event) => events.push(event) })
  session.sendTurn('ready')
  await waitFor(() => events.some((event) => event.kind === 'result'))
  assert.equal(session.setMode('plan'), true)
  await waitFor(() => events.some((event) => event.kind === 'mode' && event.mode === 'plan'))
  assert.equal(clients, 2)
  assert.equal(session.sessionId, 'same-native-session')
  assert.ok(requests.some((item) => item.client === 2 && item.method === 'session/resume' && item.params.sessionId === 'same-native-session'))
  assert.equal(events.filter((event) => event.kind === 'system').length, 1, 'policy restart must not duplicate durable session metadata')
  assert.equal(session.setMode('bypassPermissions'), true)
  await waitFor(() => events.some((event) => event.kind === 'mode' && event.mode === 'bypassPermissions'))
  assert.equal(clients, 3)
  assert.ok(requests.some((item) => item.client === 3 && item.method === 'session/set_mode' && item.params.modeId === 'dont_ask'))
  assert.deepEqual([...HERMES_SUPPORTED_MODES], ['default', 'acceptEdits', 'plan', 'bypassPermissions'])
  session.end()
})

test('a cold Hermes tab selects Plan before its first ACP policy is constructed', async () => {
  const events = []
  let clients = 0
  class ColdPlanClient {
    constructor(options) { this.options = options; this.alive = false; clients++ }
    start() { this.alive = true }
    async request(method) {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} }
      if (method === 'session/new') return {
        sessionId: 'cold-plan', models: { currentModelId: 'm', availableModels: [] },
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
      }
      if (method === 'session/prompt') {
        this.options.onNotification('session/update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'read_file search_files' } } })
        return { stopReason: 'end_turn' }
      }
      return {}
    }
    notify() { return Promise.resolve() }
    end() { this.alive = false }
  }
  const session = startHermesSession({ cwd: process.cwd(), lazy: true, clientFactory: (options) => new ColdPlanClient(options), onEvent: (event) => events.push(event) })
  assert.equal(session.started, false)
  assert.equal(session.setMode('plan'), true)
  await waitFor(() => events.some((event) => event.kind === 'mode' && event.mode === 'plan'))
  assert.equal(clients, 1)
  assert.equal(events.filter((event) => event.kind === 'system').length, 1)
  assert.equal(events.filter((event) => event.kind === 'error').length, 0)
  session.end()
})

test('opening Hermes in ask, auto-accept, plan and bypass reaches the runtime in the matching mode', async () => {
  const cases = [
    ['default', 'dont_ask', 'default'],
    ['acceptEdits', 'default', 'accept_edits'],
    ['plan', 'dont_ask', 'default'],
    ['bypassPermissions', 'default', 'dont_ask'],
  ]
  for (const [mode, initialAcpMode, expectedAcpMode] of cases) {
    const calls = []
    let currentModeId = initialAcpMode
    class ModeBootClient {
      constructor(options) { this.options = options; this.alive = false }
      start() { this.alive = true }
      async request(method, params) {
        calls.push({ method, params })
        if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} }
        if (method === 'session/new') return {
          sessionId: `boot-${mode}`,
          models: { currentModelId: 'm', availableModels: [] },
          modes: { currentModeId, availableModes: [{ id: 'default' }, { id: 'accept_edits' }, { id: 'dont_ask' }] },
        }
        if (method === 'session/prompt') {
          const text = params.prompt?.map((block) => block.text || '').join('\n') || ''
          if (text === '/tools') {
            this.options.onNotification('session/update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'read_file search_files' } } })
            return { stopReason: 'end_turn' }
          }
          return { stopReason: 'end_turn' }
        }
        if (method === 'session/set_mode') { currentModeId = params.modeId; return {} }
        return {}
      }
      notify() { return Promise.resolve() }
      end() { this.alive = false }
    }
    const events = []
    const session = startHermesSession({
      cwd: process.cwd(), mode, lazy: true,
      clientFactory: (options) => new ModeBootClient(options),
      onEvent: (event) => events.push(event),
    })
    session.sendTurn('hello')
    await waitFor(() => events.some((event) => event.kind === 'result'))
    const setMode = calls.find((call) => call.method === 'session/set_mode')
    assert.equal(setMode?.params.modeId, expectedAcpMode, `${mode} boot set_mode`)
    assert.equal(currentModeId, expectedAcpMode, `${mode} native mode after boot`)
    session.end()
  }
})

test('Hermes Plan keeps paired-room reads but strips every peer write and lifecycle action', async () => {
  const events = []
  class PeerPlanClient {
    constructor(options) {
      this.options = options
      this.alive = false
    }
    start() { this.alive = true }
    async request(method, params) {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} }
      if (method === 'session/new') return {
        sessionId: 'peer-plan', models: { currentModelId: 'm', availableModels: [] },
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
      }
      if (method === 'session/prompt') {
        if (params.prompt?.[0]?.text === '/tools') {
          this.options.onNotification('session/update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'read_file search_files mcp__thinkpool__read_terminal mcp__thinkpool__list_sessions mcp__thinkpool__read_session mcp__thinkpool__list_automations mcp__thinkpool__read_automation' } } })
        }
        return { stopReason: 'end_turn' }
      }
      return {}
    }
    notify() { return Promise.resolve() }
    end() { this.alive = false }
  }
  const session = startHermesSession({
    cwd: process.cwd(), lazy: true, hermesRole: 'ordinary',
    requiredMcpTools: hermesRequiredMcpTools('ordinary', { canSpawnWorkers: true }),
    mcpServers: { thinkpool: { marker: true } },
    mcpHttpFactory: async () => ({ url: 'http://127.0.0.1/thinkpool', close: async () => {} }),
    clientFactory: (options) => new PeerPlanClient(options), onEvent: (event) => events.push(event),
  })
  assert.equal(session.setMode('plan'), true)
  await waitFor(() => events.some((event) => event.kind === 'mode' || event.kind === 'error'))
  assert.equal(events.some((event) => event.kind === 'error'), false, JSON.stringify(events))
  assert.ok(events.some((event) => event.kind === 'mode' && event.mode === 'plan'))
  session.sendTurn('inspect only')
  await waitFor(() => events.some((event) => event.kind === 'result' || event.kind === 'error'))
  assert.equal(events.some((event) => event.kind === 'error'), false, JSON.stringify(events))
  // The fake advertises only the room and Automation read tools. Readiness
  // would fail closed if Plan still expected a mutation or lifecycle action.
  assert.ok(events.some((event) => event.kind === 'result'))
  session.end()
})

test('Hermes records a model switch only after post-switch /tools preserves the exact role inventory', async () => {
  const requests = []
  class ReconstructingClient {
    constructor(options) { this.options = options; this.alive = false }
    start() { this.alive = true }
    async request(method, params) {
      requests.push({ method, params })
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} }
      if (method === 'session/new') return { sessionId: 'reconstructing-session', models: { currentModelId: 'nous:model-a', availableModels: [{ modelId: 'nous:model-a' }, { modelId: 'nous:model-b' }] }, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } }
      if (method === 'session/prompt' && params.prompt?.[0]?.text === '/tools') {
        this.options.onNotification('session/update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'read_file search_files mcp__thinkpool__read_review_file mcp__thinkpool__run_review_check' } } })
        return { stopReason: 'end_turn' }
      }
      if (method === 'session/prompt') return { stopReason: 'end_turn' }
      return {}
    }
    notify() { return Promise.resolve() }
    end() { this.alive = false }
  }
  const events = []
  const session = startHermesSession({ cwd: process.cwd(), lazy: true, hermesRole: 'manual-review', requiredMcpTools: ['run_review_check', 'read_review_file'], clientFactory: (options) => new ReconstructingClient(options), onEvent: (event) => events.push(event) })
  session.warm()
  await waitFor(() => session.started)
  assert.equal(session.setModel('nous:model-b'), true)
  await waitFor(() => events.some((event) => event.kind === 'model-switch'))
  assert.equal(events.find((event) => event.kind === 'model-switch').status, 'success')
  assert.equal(requests.filter((item) => item.method === 'session/prompt' && item.params.prompt?.[0]?.text === '/tools').length, 2)
  session.end()
})

test('Hermes acknowledges a pinned startup model before publishing durable session state', async () => {
  const requests = []
  class StartupModelClient {
    constructor() { this.alive = false }
    start() { this.alive = true }
    async request(method, params) {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} }
      if (method === 'session/new') return {
        sessionId: 'startup-model-session',
        models: { currentModelId: 'nous:model-a', availableModels: [{ modelId: 'nous:model-a' }, { modelId: 'nous:model-b' }] },
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
      }
      if (method === 'session/set_model') requests.push({ method, params })
      return {}
    }
    notify() { return Promise.resolve() }
    end() { this.alive = false }
  }
  const events = []
  const session = startHermesSession({ cwd: process.cwd(), model: 'nous:model-b', lazy: true, clientFactory: () => new StartupModelClient(), onEvent: (event) => events.push(event) })
  session.warm()
  await waitFor(() => session.started)
  assert.deepEqual(requests, [{ method: 'session/set_model', params: { sessionId: 'startup-model-session', modelId: 'nous:model-b' } }])
  assert.equal(events.find((event) => event.kind === 'system')?.model, 'nous:model-b')
  assert.equal(events.find((event) => event.kind === 'models')?.model, 'nous:model-b')
  assert.equal(events.some((event) => event.kind === 'model-switch'), false)
  session.end()
})

test('Hermes explicitly re-sets an unchanged startup model and re-proves the reconstructed exact inventory', async () => {
  const requests = []
  class SameModelClient {
    constructor(options) { this.options = options; this.alive = false }
    start() { this.alive = true }
    async request(method, params) {
      requests.push({ method, params })
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} }
      if (method === 'session/new') return {
        sessionId: 'same-model-session',
        models: { currentModelId: 'nous:model-a', availableModels: [{ modelId: 'nous:model-a' }] },
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
      }
      if (method === 'session/prompt' && params.prompt?.[0]?.text === '/tools') {
        this.options.onNotification('session/update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'read_file search_files mcp__thinkpool__read_review_file mcp__thinkpool__run_review_check' } } })
        return { stopReason: 'end_turn' }
      }
      return {}
    }
    notify() { return Promise.resolve() }
    end() { this.alive = false }
  }
  const events = []
  const session = startHermesSession({
    cwd: process.cwd(), model: 'nous:model-a', lazy: true, hermesRole: 'manual-review', requiredMcpTools: ['run_review_check', 'read_review_file'],
    clientFactory: (options) => new SameModelClient(options), onEvent: (event) => events.push(event),
  })
  session.warm()
  await waitFor(() => session.started)
  assert.deepEqual(requests.filter((request) => request.method === 'session/set_model'), [
    { method: 'session/set_model', params: { sessionId: 'same-model-session', modelId: 'nous:model-a' } },
  ])
  assert.equal(requests.filter((request) => request.method === 'session/prompt' && request.params.prompt?.[0]?.text === '/tools').length, 2)
  assert.equal(events.some((event) => event.kind === 'model-switch'), false)
  session.end()
})

test('Hermes model switches fail visibly and reject overlapping picks', async () => {
  let rejectSwitch
  class FailingSwitchClient {
    constructor() { this.alive = false }
    start() { this.alive = true }
    async request(method) {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} }
      if (method === 'session/new') return {
        sessionId: 'failed-switch-session',
        models: { currentModelId: 'nous:model-a', availableModels: [{ modelId: 'nous:model-a' }, { modelId: 'nous:model-b' }] },
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
      }
      if (method === 'session/set_model') return new Promise((_resolve, reject) => { rejectSwitch = reject })
      return {}
    }
    notify() { return Promise.resolve() }
    end() { this.alive = false }
  }
  const events = []
  const session = startHermesSession({ cwd: process.cwd(), lazy: true, clientFactory: () => new FailingSwitchClient(), onEvent: (event) => events.push(event) })
  session.warm()
  await waitFor(() => session.started)
  assert.equal(session.setModel('nous:model-b'), true)
  await waitFor(() => typeof rejectSwitch === 'function')
  assert.equal(session.setModel('nous:model-a'), false)
  rejectSwitch(new Error('model unavailable'))
  await waitFor(() => events.some((event) => event.kind === 'model-switch' && event.status === 'failed'))
  assert.deepEqual(events.find((event) => event.kind === 'model-switch'), {
    kind: 'model-switch', status: 'failed', model: 'nous:model-a', requested: 'nous:model-b', message: 'Hermes model switch failed: model unavailable',
  })
  session.end()
})

test('Hermes process crashes never replay work and an explicit later turn resumes the same native session', async () => {
  const events = []
  let activeAtCrashBoundary = null
  let session
  session = startHermesSession({
    cwd: process.cwd(), command: process.execPath, args: [fake], lazy: true,
    env: { ...process.env, FAKE_ACP_RESUME_ANY: '1' },
    onEvent: (event) => {
      events.push(event)
      if (event.kind === 'error' && /closed unexpectedly|turn failed/.test(event.message)) activeAtCrashBoundary = session.turnActive
    },
  })
  session.sendTurn('crash')
  await waitFor(() => events.some((event) => event.kind === 'error' && /closed unexpectedly|turn failed/.test(event.message)))
  const nativeSessionId = session.sessionId
  const systemsAfterCrash = events.filter((event) => event.kind === 'system').length
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(activeAtCrashBoundary, false, 'Hermes crash publishes the falling busy edge with its error')
  assert.equal(events.filter((event) => event.kind === 'system').length, systemsAfterCrash, 'a crash must not silently respawn or replay')
  assert.equal(session.sendTurn('explicit recovery'), true)
  await waitFor(() => events.some((event) => event.kind === 'result' && event.subtype === 'success'))
  assert.equal(session.sessionId, nativeSessionId)
  assert.ok(events.filter((event) => event.kind === 'system').length > systemsAfterCrash)
  session.end()
})

test('Hermes retries one pre-inference initialize timeout before accepting the prompt', async () => {
  const events = []
  let clients = 0
  let prompts = 0
  class StartupClient {
    constructor() { this.alive = false; this.id = ++clients }
    start() { this.alive = true }
    async request(method) {
      if (method === 'initialize' && this.id === 1) throw new Error('initialize timed out after 15000ms')
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } }
      if (method === 'session/new') return { sessionId: 'startup-retry', models: { currentModelId: 'm', availableModels: [] }, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } }
      if (method === 'session/prompt') { prompts++; return { stopReason: 'end_turn' } }
      return {}
    }
    notify() { return Promise.resolve() }
    end() { this.alive = false }
  }
  const session = startHermesSession({ cwd: process.cwd(), lazy: true, clientFactory: () => new StartupClient(), onEvent: (event) => events.push(event) })
  assert.equal(session.sendTurn('one prompt only'), true)
  assert.equal(session.turnActive, true, 'the turn is active during bootstrap')
  await waitFor(() => events.some((event) => event.kind === 'result'))
  assert.equal(clients, 2)
  assert.equal(prompts, 1)
  assert.equal(events.some((event) => event.kind === 'error'), false)
  assert.equal(session.turnActive, false)
  session.end()
})

test('an explicit turn after final startup failure recreates MCP and starts the same lane cleanly', async () => {
  const events = []
  let clients = 0
  let mcpStarts = 0
  let mcpCloses = 0
  class RecoveringClient {
    constructor() { this.alive = false; this.id = ++clients }
    start() { this.alive = true }
    async request(method) {
      if (method === 'initialize' && this.id === 1) return { protocolVersion: 2, agentCapabilities: {} }
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } }
      if (method === 'session/new') return { sessionId: 'startup-recovered', models: { currentModelId: 'm', availableModels: [] }, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } }
      if (method === 'session/prompt') return { stopReason: 'end_turn' }
      return {}
    }
    notify() { return Promise.resolve() }
    end() { this.alive = false }
  }
  const session = startHermesSession({
    cwd: process.cwd(), lazy: true, mcpServers: { thinkpool: {} },
    mcpHttpFactory: async () => ({ url: `http://127.0.0.1:${9000 + ++mcpStarts}`, close: async () => { mcpCloses++ } }),
    clientFactory: () => new RecoveringClient(), onEvent: (event) => events.push(event),
  })
  assert.equal(session.sendTurn('first attempt'), true)
  await waitFor(() => events.some((event) => event.kind === 'error' && /Unsupported Hermes ACP protocol/.test(event.message)))
  assert.equal(mcpCloses, 1)
  assert.equal(session.sendTurn('explicit retry'), true)
  await waitFor(() => events.some((event) => event.kind === 'result' && event.subtype === 'success'))
  assert.equal(mcpStarts, 2)
  assert.equal(clients, 2)
  session.end()
})

test('Hermes Stop during bootstrap owns one aborted boundary and sends no prompt', async () => {
  const events = []
  let rejectInitialize
  let prompts = 0
  class BootingClient {
    constructor() { this.alive = false }
    start() { this.alive = true }
    request(method) {
      if (method === 'initialize') return new Promise((_resolve, reject) => { rejectInitialize = reject })
      if (method === 'session/prompt') prompts++
      return Promise.resolve({})
    }
    notify() { return Promise.resolve() }
    end() { this.alive = false; rejectInitialize?.(new Error('ACP client ended')) }
  }
  const session = startHermesSession({ cwd: process.cwd(), lazy: true, clientFactory: () => new BootingClient(), onEvent: (event) => events.push(event) })
  assert.equal(session.sendTurn('stop before inference'), true)
  await waitFor(() => typeof rejectInitialize === 'function')
  session.abort()
  await waitFor(() => events.some((event) => event.kind === 'result'))
  assert.deepEqual(events.filter((event) => event.kind === 'result').map((event) => event.subtype), ['aborted'])
  assert.equal(events.some((event) => event.kind === 'error'), false)
  assert.equal(prompts, 0)
  assert.equal(session.turnActive, false)
  session.end()
})

test('Hermes close requests a clean ACP session shutdown', async () => {
  const closeFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hermes-close-')), 'closed')
  const events = []
  const session = startHermesSession({ cwd: process.cwd(), command: process.execPath, args: [fake], lazy: true, env: { ...process.env, FAKE_ACP_CLOSE_FILE: closeFile }, onEvent: (event) => events.push(event) })
  session.sendTurn('hello')
  await waitFor(() => events.some((event) => event.kind === 'result'))
  session.end()
  await waitFor(() => fs.existsSync(closeFile))
  fs.rmSync(path.dirname(closeFile), { recursive: true, force: true })
})

test('Hermes image blocks are native ACP payloads and contain no host path', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hermes-image-'))
  const imagePath = path.join(dir, 'marker.png')
  fs.writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  let prompt = null
  class MemoryClient {
    constructor() { this.alive = false }
    start() { this.alive = true }
    async request(method, params) {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } }
      if (method === 'session/new') return { sessionId: 'image-session', models: { currentModelId: 'm', availableModels: [] }, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } }
      if (method === 'session/prompt') { prompt = params.prompt; return { stopReason: 'end_turn' } }
      return {}
    }
    notify() {}
    end() { this.alive = false }
  }
  const session = startHermesSession({ cwd: dir, lazy: true, clientFactory: () => new MemoryClient() })
  session.sendTurn('inspect', { images: [imagePath] })
  await waitFor(() => Array.isArray(prompt))
  const image = prompt.find((block) => block.type === 'image')
  assert.deepEqual(image, { type: 'image', mimeType: 'image/png', data: 'iVBORw==' })
  assert.doesNotMatch(JSON.stringify(prompt), new RegExp(imagePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  session.end()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('Hermes resume preserves the requested ACP identity and missing resume fails honestly', async () => {
  const resumedEvents = []
  const resumed = startHermesSession({ cwd: process.cwd(), resume: 'fake-resume', command: process.execPath, args: [fake], lazy: true, onEvent: (event) => resumedEvents.push(event) })
  resumed.sendTurn('hello')
  await waitFor(() => resumedEvents.some((event) => event.kind === 'result'))
  assert.equal(resumed.sessionId, 'fake-resume')
  assert.doesNotMatch(JSON.stringify(resumedEvents), /replayed/)
  resumed.end()

  const missingEvents = []
  const missing = startHermesSession({ cwd: process.cwd(), resume: 'does-not-exist', command: process.execPath, args: [fake], lazy: true, onEvent: (event) => missingEvents.push(event) })
  missing.sendTurn('hello')
  await waitFor(() => missingEvents.some((event) => event.kind === 'error'))
  assert.equal(missing.sessionId, 'does-not-exist')
  assert.match(missingEvents.find((event) => event.kind === 'error').message, /no fresh session was substituted/)
  missing.end()
})

test('Hermes proves required thinkpool MCP tools before accepting a user turn', async () => {
  const requests = []
  const requiredMcpTools = hermesRequiredMcpTools('ordinary', { canSpawnWorkers: true })
  const ordinaryInventory = hermesExactInventory('ordinary', { mcpTools: requiredMcpTools })
  const mcpInventory = requiredMcpTools.map((name) => `mcp__thinkpool__${name}`).join(' ')
  class InventoryClient {
    constructor(options) { this.options = options; this.alive = false }
    start() { this.alive = true }
    async request(method, params) {
      requests.push({ method, params })
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } }
      if (method === 'session/new') return { sessionId: 'inventory-session', models: { currentModelId: 'm', availableModels: [] }, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } }
      if (method === 'session/prompt') {
        const text = params.prompt?.[0]?.text
        if (text === '/tools') this.options.onNotification('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [{ name: 'credits', description: 'Safe balance', input: null }, { name: 'reasoning', description: 'Session effort', input: { hint: 'level' } }],
          },
        })
        this.options.onNotification('session/update', { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: text === '/tools' ? `${ordinaryInventory.builtinTools.join(' ')} ${mcpInventory}` : 'USER_OK' } } })
        return { stopReason: 'end_turn' }
      }
      return {}
    }
    notify() { return Promise.resolve() }
    end() { this.alive = false }
  }
  const events = []
  const session = startHermesSession({
    cwd: process.cwd(), lazy: true, mcpServers: { thinkpool: { marker: true } },
    requiredMcpTools,
    clientFactory: (options) => new InventoryClient(options),
    mcpHttpFactory: async () => ({ url: 'http://127.0.0.1/thinkpool', close: async () => {} }),
    onEvent: (event) => events.push(event),
  })
  session.sendTurn('real user turn')
  await waitFor(() => events.some((event) => event.kind === 'result'))
  assert.deepEqual(requests.filter((item) => item.method === 'session/prompt').map((item) => item.params.prompt[0].text), ['/tools', 'real user turn'])
  assert.equal(events.some((event) => event.kind === 'assistant_stream' && /mcp__thinkpool__/.test(event.text)), false)
  assert.ok(events.some((event) => event.kind === 'system' && event.commands?.some((command) => command.name === '/credits')))
  assert.ok(events.some((event) => event.kind === 'system' && event.commands?.some((command) => command.name === '/reasoning' && command.inputHint === 'level')))
  assert.ok(events.some((event) => event.kind === 'assistant_stream' && event.text === 'USER_OK'))
  session.end()
})

test('Hermes retries MCP registration once, then fails closed when required room tools stay absent', async () => {
  const requiredMcpTools = hermesRequiredMcpTools('ordinary', { canSpawnWorkers: true })
  let resumes = 0
  let userPromptReached = false
  class MissingInventoryClient {
    constructor(options) { this.options = options; this.alive = false }
    start() { this.alive = true }
    async request(method, params) {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } }
      if (method === 'session/new') return { sessionId: 'missing-inventory-session', models: { currentModelId: 'm', availableModels: [] }, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } }
      if (method === 'session/resume') { resumes++; return { models: { currentModelId: 'm', availableModels: [] }, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } } }
      if (method === 'session/prompt') {
        const text = params.prompt?.[0]?.text
        if (text !== '/tools') userPromptReached = true
        this.options.onNotification('session/update', { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'built-in tools only' } } })
        return { stopReason: 'end_turn' }
      }
      return {}
    }
    notify() { return Promise.resolve() }
    end() { this.alive = false }
  }
  const events = []
  const session = startHermesSession({
    cwd: process.cwd(), lazy: true, mcpServers: { thinkpool: { marker: true } },
    requiredMcpTools,
    clientFactory: (options) => new MissingInventoryClient(options),
    mcpHttpFactory: async () => ({ url: 'http://127.0.0.1/thinkpool', close: async () => {} }),
    onEvent: (event) => events.push(event),
  })
  session.sendTurn('must never reach the model')
  await waitFor(() => events.some((event) => event.kind === 'error'))
  assert.equal(resumes, 1)
  assert.equal(userPromptReached, false)
  const message = events.find((event) => event.kind === 'error').message
  assert.match(message, /missing/)
  for (const name of requiredMcpTools) assert.match(message, new RegExp(name))
  session.end()
})

test('two Hermes sessions keep worktree and lane MCP endpoints distinct', async () => {
  const seen = []
  class MemoryClient {
    constructor() { this.alive = false; this.index = seen.length }
    start() { this.alive = true }
    async request(method, params) {
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} }
      if (method === 'session/new') {
        seen.push(params)
        return { sessionId: `s${seen.length}`, models: { currentModelId: 'm', availableModels: [] }, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } }
      }
      if (method === 'session/prompt') return { stopReason: 'end_turn' }
      return {}
    }
    notify() {}
    end() { this.alive = false }
  }
  const make = (cwd, marker) => startHermesSession({
    cwd, lazy: true, mcpServers: { thinkpool: { marker } },
    clientFactory: () => new MemoryClient(),
    mcpHttpFactory: async ({ sdkServer }) => ({ url: `http://127.0.0.1/${sdkServer.marker}`, close: async () => {} }),
  })
  const a = make('/tmp/hermes-lane-a', 'lane-a')
  const b = make('/tmp/hermes-lane-b', 'lane-b')
  a.sendTurn('a'); b.sendTurn('b')
  await waitFor(() => seen.length === 2)
  assert.deepEqual(new Set(seen.map((params) => params.cwd)), new Set(['/tmp/hermes-lane-a', '/tmp/hermes-lane-b']))
  assert.deepEqual(new Set(seen.map((params) => params.mcpServers[0].url)), new Set(['http://127.0.0.1/lane-a', 'http://127.0.0.1/lane-b']))
  a.end(); b.end()
})

test('Hermes update_profile is auto-allowed like Claude under either MCP name form, and plan mode still cannot save', async () => {
  const run = async ({ title, mode = 'default' }) => {
    let outcome
    let cards = 0
    class ProfileClient {
      constructor(options) { this.options = options; this.alive = false }
      start() { this.alive = true }
      async request(method, params) {
        if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: {} }
        if (method === 'session/new') return { sessionId: `profile-${title}-${mode}`, models: { currentModelId: 'm', availableModels: [] }, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } }
        if (method === 'session/prompt') {
          if (params.prompt?.[0]?.text === '/tools') {
            this.options.onNotification('session/update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'read_file search_files' } } })
            return { stopReason: 'end_turn' }
          }
          outcome = await this.options.onRequest('session/request_permission', {
            sessionId: params.sessionId,
            toolCall: { toolCallId: 'profile-tool', title, rawInput: { op: 'add', section: 'Facts', text: 'x' } },
            options: [{ optionId: 'allow_once', kind: 'allow_once', name: 'Allow' }],
          }, 7)
          return { stopReason: 'end_turn' }
        }
        return {}
      }
      notify() { return Promise.resolve() }
      end() { this.alive = false }
    }
    const events = []
    const session = startHermesSession({
      cwd: process.cwd(), mode, lazy: true,
      clientFactory: (options) => new ProfileClient(options),
      requestPermission: async () => { cards++; return 'deny' },
      onEvent: (event) => events.push(event),
    })
    session.sendTurn('profile')
    await waitFor(() => events.some((event) => event.kind === 'result'))
    session.end()
    return { outcome, cards }
  }
  for (const title of ['mcp_thinkpool_update_profile', 'mcp__thinkpool__update_profile']) {
    assert.deepEqual(await run({ title }), { outcome: { outcome: { outcome: 'selected', optionId: 'allow_once' } }, cards: 0 }, title)
    assert.deepEqual(await run({ title, mode: 'plan' }), { outcome: { outcome: { outcome: 'cancelled' } }, cards: 0 }, `${title} in plan`)
  }
  // propose_profile only records a pending Remember this? offer; it never writes,
  // so it is auto-allowed like update_profile and still cancelled in plan mode.
  for (const title of ['mcp_thinkpool_propose_profile', 'mcp__thinkpool__propose_profile']) {
    assert.deepEqual(await run({ title }), { outcome: { outcome: { outcome: 'selected', optionId: 'allow_once' } }, cards: 0 }, title)
    assert.deepEqual(await run({ title, mode: 'plan' }), { outcome: { outcome: { outcome: 'cancelled' } }, cards: 0 }, `${title} in plan`)
  }
})
