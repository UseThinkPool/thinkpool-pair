import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildCodexAppServerArgs,
  CodexAppServerClient,
  codexAppServerGate,
} from './codex-app-server.mjs'
import { codexApprovalCard, codexApprovalResponse, codexUserInputResponse, startCodexSession } from './codex-session.mjs'
import { codexCatastrophicHookCliArgs } from './catastrophic-command-guard.mjs'

const waitFor = async (predicate, timeoutMs = 1000) => {
  const until = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > until) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

function fakeStallClock() {
  let now = 0
  let tick = null
  let cleared = false
  return {
    options: {
      now: () => now,
      setInterval(fn) { tick = fn; return { unref() {} } },
      clearInterval() { cleared = true; tick = null },
      intervalMs: 10,
      stallMs: 100,
      forceStopMs: 300,
    },
    advance(ms) { now += ms; tick?.() },
    get cleared() { return cleared },
  }
}

function fakeStdioServer(handler) {
  const outgoing = []
  let child
  const spawnImpl = () => {
    child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    let buffered = ''
    child.stdin = new Writable({
      write(chunk, _encoding, done) {
        buffered += String(chunk)
        const lines = buffered.split('\n')
        buffered = lines.pop()
        for (const line of lines) {
          if (!line.trim()) continue
          const message = JSON.parse(line)
          outgoing.push(message)
          handler(message, (reply) => child.stdout.write(`${JSON.stringify(reply)}\n`))
        }
        done()
      },
    })
    child.kill = () => { child.emit('close', 0); return true }
    return child
  }
  return {
    spawnImpl,
    outgoing,
    send(message) { child.stdout.write(`${JSON.stringify(message)}\n`) },
    sendRaw(line) { child.stdout.write(`${line}\n`) },
  }
}

test('App Server gate admits current and future versions, honors the kill switch, and rejects too-old versions', () => {
  assert.deepEqual(codexAppServerGate({ env: {}, execFile: () => 'codex-cli 0.144.1' }), {
    enabled: true,
    reason: null,
    version: '0.144.1',
  })
  assert.deepEqual(codexAppServerGate({ env: { TP_CODEX_APP_SERVER: '0' }, execFile: () => 'codex-cli 0.144.1' }), {
    enabled: false,
    reason: 'TP_CODEX_APP_SERVER disables App Server',
    version: null,
  })
  assert.deepEqual(codexAppServerGate({ env: {}, execFile: () => 'codex-cli 0.143.9' }), {
    enabled: false,
    reason: 'Codex 0.143.9 is older than 0.144.1',
    version: '0.143.9',
  })
  assert.deepEqual(codexAppServerGate({ env: {}, execFile: () => 'codex-cli 0.146.0' }), {
    enabled: true,
    reason: null,
    version: '0.146.0',
  })
  assert.equal(codexAppServerGate({ env: {}, execFile: () => 'codex-cli 99.0.0' }).enabled, true)
  assert.equal(codexAppServerGate({ env: {}, execFile: () => 'nightly' }).enabled, false)
})

test('App Server args preserve provider, peer MCP, and shared git writable root', () => {
  assert.deepEqual(buildCodexAppServerArgs({
    providerConfig: 'model_provider="custom"',
    mcpUrl: 'http://127.0.0.1:1234/mcp',
    writableDirs: ['/repo/.git'],
  }), [
    ...codexCatastrophicHookCliArgs(),
    'app-server', '--stdio',
    '-c', 'model_provider="custom"',
    '-c', 'mcp_servers.thinkpool.url="http://127.0.0.1:1234/mcp"',
    '-c', 'mcp_servers.thinkpool.required=true',
    '-c', 'mcp_servers.thinkpool.tool_timeout_sec=3600',
    '-c', 'sandbox_workspace_write.writable_roots=["/repo/.git"]',
  ])
})

test('App Server only requires thinkpool MCP when the room endpoint exists', () => {
  assert.deepEqual(buildCodexAppServerArgs({}), [...codexCatastrophicHookCliArgs(), 'app-server', '--stdio'])
  assert.deepEqual(buildCodexAppServerArgs({ serviceTier: 'fast' }), [
    ...codexCatastrophicHookCliArgs(), 'app-server', '--stdio',
    '-c', 'service_tier="fast"', '-c', 'features.fast_mode=true',
  ])
})

test('fake stdio proves initialize, thread/turn lifecycle, images, completion, and server-request replies', async () => {
  const notifications = []
  const requests = []
  const server = fakeStdioServer((message, send) => {
    if (message.method === 'initialize') send({ id: message.id, result: { userAgent: 'codex', codexHome: '/tmp', platformFamily: 'unix', platformOs: 'macos' } })
    else if (message.method === 'thread/start') send({ id: message.id, result: { thread: { id: 'thread-1' } } })
    else if (message.method === 'thread/resume') send({ id: message.id, result: { thread: { id: message.params.threadId } } })
    else if (message.method === 'turn/start') send({ id: message.id, result: { turn: { id: 'turn-1' } } })
    else if (message.method === 'turn/steer') send({ id: message.id, result: { turnId: 'turn-1' } })
    else if (message.method === 'turn/interrupt') send({ id: message.id, result: {} })
    else if (message.method === 'thread/compact/start') send({ id: message.id, result: {} })
    else if (message.method === 'account/usage/read') send({ id: message.id, result: { summary: { lifetimeTokens: 42 } } })
    else if (message.method === 'account/rateLimits/read') send({ id: message.id, result: { rateLimits: { primary: { usedPercent: 7 } } } })
    else if (message.method === 'review/start') send({ id: message.id, result: { reviewThreadId: message.params.threadId, turn: { id: 'review-1' } } })
  })
  const client = new CodexAppServerClient({
    cwd: '/repo',
    env: {},
    spawnImpl: server.spawnImpl,
    onNotification: (method, params) => notifications.push({ method, params }),
    onServerRequest: async (method, params) => {
      requests.push({ method, params })
      return method === 'item/tool/requestUserInput'
        ? { answers: { db: { answers: ['Postgres'] } } }
        : { decision: 'accept' }
    },
  })
  await client.start()
  assert.equal(server.outgoing[0].method, 'initialize')
  assert.equal(server.outgoing[1].method, 'initialized')
  const threadId = await client.startThread({ cwd: '/repo', model: 'gpt-test', serviceTier: 'fast', sandbox: 'workspace-write', approvalPolicy: 'untrusted' })
  assert.equal(threadId, 'thread-1')
  assert.equal(server.outgoing.find((message) => message.method === 'thread/start').params.serviceTier, 'fast')
  let mcpReady = false
  const readiness = client.waitForMcpServer({ threadId, name: 'thinkpool', timeoutMs: 1000 }).then(() => { mcpReady = true })
  server.send({ method: 'mcpServer/startupStatus/updated', params: { threadId, name: 'thinkpool', status: 'starting', error: null, failureReason: null } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(mcpReady, false)
  server.send({ method: 'mcpServer/startupStatus/updated', params: { threadId, name: 'thinkpool', status: 'ready', error: null, failureReason: null } })
  await readiness
  assert.equal(mcpReady, true)
  assert.equal(await client.startThread({ threadId: 'thread-old', cwd: '/repo' }), 'thread-old')
  const turnId = await client.startTurn({ threadId, input: 'look', images: ['/tmp/snap.png'], serviceTier: 'fast', effort: 'high' })
  assert.equal(turnId, 'turn-1')
  const turnRequest = server.outgoing.find((message) => message.method === 'turn/start')
  assert.deepEqual(turnRequest.params.input, [
    { type: 'text', text: 'look' },
    { type: 'localImage', path: '/tmp/snap.png' },
  ])
  assert.equal(turnRequest.params.serviceTier, 'fast')

  const completed = client.waitForTurn(turnId)
  server.sendRaw('{not json')
  server.send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'msg-1', delta: 'hi' } })
  server.send({ id: 'approval-1', method: 'item/commandExecution/requestApproval', params: { threadId, turnId, itemId: 'cmd-1', startedAtMs: 1, command: 'npm test' } })
  server.send({ id: 'approval-2', method: 'item/fileChange/requestApproval', params: { threadId, turnId, itemId: 'edit-1', startedAtMs: 1 } })
  server.send({ id: 'question-1', method: 'item/tool/requestUserInput', params: { threadId, turnId, itemId: 'ask-1', questions: [{ id: 'db', header: 'Database', question: 'Which database?', options: [{ label: 'Postgres', description: 'Use Postgres.' }] }] } })
  server.send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items: [] } } })
  assert.equal((await completed).turn.status, 'completed')
  await waitFor(() => server.outgoing.some((message) => message.id === 'approval-1') && server.outgoing.some((message) => message.id === 'approval-2') && server.outgoing.some((message) => message.id === 'question-1'))
  assert.deepEqual(server.outgoing.find((message) => message.id === 'approval-1'), { id: 'approval-1', result: { decision: 'accept' } })
  assert.deepEqual(server.outgoing.find((message) => message.id === 'approval-2'), { id: 'approval-2', result: { decision: 'accept' } })
  assert.deepEqual(server.outgoing.find((message) => message.id === 'question-1'), { id: 'question-1', result: { answers: { db: { answers: ['Postgres'] } } } })
  assert.equal(requests[0].method, 'item/commandExecution/requestApproval')
  assert.equal(requests[1].method, 'item/fileChange/requestApproval')
  assert.equal(requests[2].method, 'item/tool/requestUserInput')
  assert.equal(notifications.some((event) => event.method === 'item/agentMessage/delta'), true)
  await client.steer({ threadId, turnId, input: 'also check lint', images: ['/tmp/second.png'] })
  await client.interrupt({ threadId, turnId })
  await client.compact({ threadId })
  assert.equal((await client.accountUsage()).summary.lifetimeTokens, 42)
  assert.equal((await client.accountRateLimits()).rateLimits.primary.usedPercent, 7)
  assert.equal((await client.startReview({ threadId, target: { type: 'uncommittedChanges' } })).turn.id, 'review-1')
  assert.equal(server.outgoing.find((message) => message.method === 'review/start').params.delivery, 'inline')
  client.end()
})

test('App Server MCP readiness fails closed on startup failure', async () => {
  const server = fakeStdioServer((message, send) => {
    if (message.method === 'initialize') send({ id: message.id, result: {} })
  })
  const client = new CodexAppServerClient({ cwd: '/repo', env: {}, spawnImpl: server.spawnImpl })
  await client.start()
  const readiness = client.waitForMcpServer({ threadId: 'thread-failed-mcp', name: 'thinkpool', timeoutMs: 1000 })
  server.send({
    method: 'mcpServer/startupStatus/updated',
    params: { threadId: 'thread-failed-mcp', name: 'thinkpool', status: 'failed', error: 'connection refused', failureReason: 'transport' },
  })
  await assert.rejects(readiness, /thinkpool failed to start: connection refused/)
  client.end()
})

test('Codex approval cards use current room decisions and protocol response shapes', () => {
  const questions = [{ id: 'db', header: 'Database', question: 'Which database?', options: [{ label: 'Postgres', description: 'Use Postgres.' }] }]
  assert.deepEqual(codexApprovalCard('item/tool/requestUserInput', {
    itemId: 'ask-1', questions, autoResolutionMs: 60000,
  }), {
    id: 'ask-1', toolName: 'AskUserQuestion', input: { questions }, risk: 'ask', questions,
    asker: 'Codex', answerFormat: 'codex', autoResolutionMs: 60000,
  })
  assert.deepEqual(codexApprovalCard('item/commandExecution/requestApproval', {
    approvalId: 'approval-2', itemId: 'cmd-1', command: 'rm notes.txt', cwd: '/repo',
  }), {
    id: 'approval-2', toolName: 'Bash', input: { command: 'rm notes.txt', cwd: '/repo' }, risk: 'high',
  })
  assert.deepEqual(codexApprovalCard('item/fileChange/requestApproval', { itemId: 'edit-1', reason: 'write it' }, {
    changes: [{ path: '/repo/a.js', kind: 'update' }],
  }), {
    id: 'edit-1', toolName: 'Edit', input: { file_path: '/repo/a.js', path: '/repo/a.js', kind: 'update', reason: 'write it' }, risk: 'medium',
  })
  assert.deepEqual(codexApprovalResponse('allow'), { decision: 'accept' })
  assert.deepEqual(codexApprovalResponse('always'), { decision: 'acceptForSession' })
  assert.deepEqual(codexApprovalResponse('deny'), { decision: 'decline' })
  assert.deepEqual(codexApprovalResponse(undefined), { decision: 'decline' })
  assert.deepEqual(codexUserInputResponse({
    decision: 'answer:Database: Postgres',
    answers: { db: { answers: ['Postgres'] }, ignored: { answers: ['nope'] } },
  }, questions), { answers: { db: { answers: ['Postgres'] } } })
  assert.deepEqual(codexUserInputResponse('answer:Database: SQLite', questions), { answers: { db: { answers: ['SQLite'] } } })
  assert.deepEqual(codexUserInputResponse('dismiss', questions), { answers: {} })
})

test('session replaces transient App Server prose with one durable row, maps plans, routes approval, steers, and interrupts', async () => {
  const events = []
  const permissions = []
  let factoryOptions
  let completeTurn
  const calls = { steer: [], interrupt: [] }
  const appServerFactory = (options) => {
    factoryOptions = options
    return {
      async start() {},
      async startThread() { return 'thread-app' },
      async startTurn() { return 'turn-app' },
      waitForTurn() { return new Promise((resolve) => { completeTurn = resolve }) },
      async steer(params) { calls.steer.push(params); return { turnId: 'turn-app' } },
      async interrupt(params) { calls.interrupt.push(params); return {} },
      end() {},
    }
  }
  const session = startCodexSession({
    cwd: process.cwd(),
    onEvent: (event) => events.push(event),
    requestPermission: async (request) => {
      permissions.push(request)
      return request.risk === 'ask'
        ? { decision: 'answer:Database: Postgres', answers: { db: { answers: ['Postgres'] } } }
        : 'allow'
    },
    appServerGate: () => ({ enabled: true, version: '0.144.1', reason: null }),
    appServerFactory,
  })
  session.sendTurn('first', { images: ['/tmp/one.png'] })
  await waitFor(() => session.turnActive && typeof completeTurn === 'function')
  assert.equal(session.canSteer, true)
  factoryOptions.onNotification('item/started', { threadId: 'thread-app', turnId: 'turn-app', item: { id: 'msg-1', type: 'agentMessage', text: '' } })
  factoryOptions.onNotification('item/agentMessage/delta', { threadId: 'thread-app', turnId: 'turn-app', itemId: 'msg-1', delta: 'hello ' })
  factoryOptions.onNotification('item/agentMessage/delta', { threadId: 'thread-app', turnId: 'turn-app', itemId: 'msg-1', delta: 'world' })
  factoryOptions.onNotification('item/completed', { threadId: 'thread-app', turnId: 'turn-app', item: { id: 'msg-1', type: 'agentMessage', text: 'hello world' } })
  factoryOptions.onNotification('turn/plan/updated', { threadId: 'thread-app', turnId: 'turn-app', plan: [{ step: 'Build seam', status: 'inProgress' }] })
  const approval = await factoryOptions.onServerRequest('item/commandExecution/requestApproval', { threadId: 'thread-app', turnId: 'turn-app', itemId: 'cmd-1', command: 'npm test' })
  assert.deepEqual(approval, { decision: 'accept' })
  const question = await factoryOptions.onServerRequest('item/tool/requestUserInput', {
    threadId: 'thread-app', turnId: 'turn-app', itemId: 'ask-1', questions: [{ id: 'db', header: 'Database', question: 'Which database?', options: [] }],
  })
  assert.deepEqual(question, { answers: { db: { answers: ['Postgres'] } } })
  session.sendTurn('steer this', { images: ['/tmp/two.png'] })
  await waitFor(() => calls.steer.length === 1)
  assert.deepEqual(calls.steer[0].images, ['/tmp/two.png'])
  session.abort()
  await waitFor(() => calls.interrupt.length === 1)
  completeTurn({ turn: { id: 'turn-app', status: 'interrupted', items: [] } })
  await waitFor(() => events.some((event) => event.kind === 'result'))

  // Production ordering (X8CEP/c783c05c): the aborted boundary landed first,
  // then App Server emitted a Bash start 89ms later and its result 159.9s later.
  // Neither notification nor a late approval may cross the closed turn fence.
  const eventCountAtAbort = events.length
  const permissionCountAtAbort = permissions.length
  factoryOptions.onNotification('item/started', {
    threadId: 'thread-app', turnId: 'turn-app',
    item: { id: 'late-command', type: 'commandExecution', command: 'sleep 160', status: 'inProgress' },
  })
  factoryOptions.onNotification('item/completed', {
    threadId: 'thread-app', turnId: 'turn-app',
    item: { id: 'late-command', type: 'commandExecution', command: 'sleep 160', status: 'completed', aggregatedOutput: '', exitCode: 0 },
  })
  factoryOptions.onNotification('error', {
    threadId: 'thread-app', turnId: 'turn-app',
    error: { message: 'late provider error' }, willRetry: false,
  })
  assert.deepEqual(await factoryOptions.onServerRequest('item/commandExecution/requestApproval', {
    threadId: 'thread-app', turnId: 'turn-app', itemId: 'late-command', command: 'sleep 160',
  }), { decision: 'decline' })
  assert.equal(events.length, eventCountAtAbort, 'no event may be persisted after the aborted boundary')
  assert.equal(permissions.length, permissionCountAtAbort, 'no permission card may be raised for a closed turn')
  assert.equal(session.turnActive, false)

  const prose = events.filter((event) => event.kind === 'assistant')
    .flatMap((event) => event.blocks || []).filter((block) => block.type === 'text').map((block) => block.text)
  assert.deepEqual(prose, ['hello world'])
  const snapshots = events.filter((event) => event.kind === 'assistant_stream')
  assert.deepEqual(snapshots.map((event) => event.text), ['hello ', 'hello world'])
  assert.equal(new Set(snapshots.map((event) => event.cid)).size, 1)
  assert.equal(events.find((event) => event.kind === 'assistant' && event.blocks?.[0]?.type === 'text').replacesCid, snapshots[0].cid)
  const plan = events.flatMap((event) => event.blocks || []).find((block) => block.name === 'TodoWrite')
  assert.deepEqual(plan.input.todos, [{ content: 'Build seam', activeForm: 'Build seam', status: 'in_progress' }])
  assert.equal(permissions[0].toolName, 'Bash')
  assert.equal(permissions[1].toolName, 'AskUserQuestion')
  assert.equal(events.find((event) => event.kind === 'result').subtype, 'aborted')
  assert.equal(events.some((event) => event.kind === 'note' && event.text.includes('App Server active')), false)
  factoryOptions.onClose(new Error('idle process exited'))
  assert.equal(session.canSteer, false)
  assert.equal(events.some((event) => event.kind === 'note' && event.text.includes('later turns will use codex exec')), true)
  session.end()
})

test('incomplete App Server prose settles before the terminal result boundary', async () => {
  const events = []
  let factoryOptions
  let completeTurn
  const session = startCodexSession({
    cwd: process.cwd(),
    onEvent: (event) => events.push(event),
    appServerGate: () => ({ enabled: true, version: '0.144.1', reason: null }),
    appServerFactory: (options) => {
      factoryOptions = options
      return {
        async start() {},
        async startThread() { return 'thread-partial-order' },
        async startTurn() { return 'turn-partial-order' },
        waitForTurn() { return new Promise((resolve) => { completeTurn = resolve }) },
        async interrupt() { return {} },
        end() {},
      }
    },
  })

  session.sendTurn('preserve partial prose')
  await waitFor(() => session.turnActive && typeof completeTurn === 'function')
  factoryOptions.onNotification('item/started', {
    threadId: 'thread-partial-order', turnId: 'turn-partial-order',
    item: { id: 'partial-message', type: 'agentMessage', text: '' },
  })
  factoryOptions.onNotification('item/agentMessage/delta', {
    threadId: 'thread-partial-order', turnId: 'turn-partial-order',
    itemId: 'partial-message', delta: 'partial final text',
  })
  completeTurn({ turn: { id: 'turn-partial-order', status: 'completed', items: [] } })
  await waitFor(() => events.some((event) => event.kind === 'result') && events.some((event) => event.kind === 'assistant'))

  const durable = events.filter((event) => event.kind === 'assistant' || event.kind === 'result')
  assert.deepEqual(durable.map((event) => event.kind), ['assistant', 'result'])
  assert.equal(durable[0].blocks?.[0]?.text, 'partial final text')
  session.end()
})

test('Codex watchdog replaces a delivered silent turn with one state-aware continuation and preserves a boundary model switch', async () => {
  const clock = fakeStallClock()
  const events = []
  const starts = []
  const completions = new Map()
  const execLaunches = []
  const spawnImpl = (_command, args) => {
    execLaunches.push(args)
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => true
    setImmediate(() => {
      child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'thread-delivered-stall' })}\n`)
      child.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: {} })}\n`)
      child.stdout.end()
      child.emit('close', 0)
    })
    return child
  }
  let session
  session = startCodexSession({
    cwd: process.cwd(),
    model: 'gpt-5.6-sol',
    models: [{ value: 'gpt-5.6-sol' }, { value: 'gpt-5.6-terra' }],
    onEvent: (event) => {
      events.push(event)
      if (event.kind === 'result' && event.subtype === 'aborted') {
        assert.equal(session.setModel('gpt-5.6-terra'), true)
      }
    },
    stallOptions: clock.options,
    appServerGate: () => ({ enabled: true, version: '0.144.1', reason: null }),
    appServerFactory: () => ({
      async start() {},
      async startThread() { return 'thread-delivered-stall' },
      async startTurn(params) {
        const id = `turn-delivered-${starts.length + 1}`
        starts.push({ id, params })
        return id
      },
      waitForTurn(id) { return new Promise((resolve) => completions.set(id, resolve)) },
      async interrupt({ turnId }) {
        completions.get(turnId)?.({ turn: { id: turnId, status: 'interrupted', items: [] } })
        return {}
      },
      end() {
        for (const [turnId, complete] of completions) complete({ turn: { id: turnId, status: 'interrupted', items: [] } })
      },
    }),
    spawnImpl,
  })

  session.sendTurn('do not replay after native acceptance')
  await waitFor(() => starts.length === 1)
  clock.advance(101)
  clock.advance(200)
  await waitFor(() => execLaunches.length === 1 && events.filter((event) => event.kind === 'result').length === 2)

  assert.equal(starts.length, 1, 'accepted App Server turn is never started twice')
  assert.equal(execLaunches.length, 1, 'one distinct recovery continuation runs through the fresh transport')
  assert.ok(execLaunches[0].includes('gpt-5.6-terra'), 'queued recovery uses the model selected at the aborted boundary')
  assert.doesNotMatch(execLaunches[0].at(-1), /do not replay after native acceptance/)
  assert.match(execLaunches[0].at(-1), /inspect the current workspace state/i)
  assert.equal(events.filter((event) => event.kind === 'result' && event.subtype === 'aborted').length, 1)
  assert.match(events.find((event) => event.kind === 'error')?.message || '', /original prompt was not replayed/i)
  session.end()
})

test('Codex watchdog treats App Server token usage as native liveness', async () => {
  const clock = fakeStallClock()
  const events = []
  let factoryOptions
  let completeTurn
  let ended = false
  const session = startCodexSession({
    cwd: process.cwd(),
    onEvent: (event) => events.push(event),
    stallOptions: clock.options,
    appServerGate: () => ({ enabled: true, version: '0.144.1', reason: null }),
    appServerFactory: (options) => {
      factoryOptions = options
      return {
        async start() {},
        async startThread() { return 'thread-token-liveness' },
        async startTurn() { return 'turn-token-liveness' },
        waitForTurn() { return new Promise((resolve) => { completeTurn = resolve }) },
        end() { ended = true },
      }
    },
  })

  session.sendTurn('reason for longer than the visible-output window')
  await waitFor(() => typeof completeTurn === 'function')
  clock.advance(250)
  const quietSince = session.lastLivenessAt
  factoryOptions.onNotification('thread/tokenUsage/updated', {
    threadId: 'thread-token-liveness',
    turnId: 'turn-token-liveness',
    tokenUsage: {
      last: { totalTokens: 120_000 },
      total: { inputTokens: 200_000, cachedInputTokens: 180_000, outputTokens: 20_000 },
      modelContextWindow: 258_400,
    },
  })
  assert.ok(session.lastLivenessAt > quietSince, 'the room roster reads the same clock')
  clock.advance(250)

  assert.equal(ended, false, 'native token progress keeps the App Server transport alive')
  assert.equal(events.some((event) => event.kind === 'error'), false)
  assert.equal(session.turnActive, true)

  completeTurn({ turn: { id: 'turn-token-liveness', status: 'completed', items: [] } })
  await waitFor(() => events.some((event) => event.kind === 'result'))
  session.end()
})

test('Codex watchdog treats non-rendered exec JSONL as native liveness', async () => {
  const clock = fakeStallClock()
  const events = []
  let child
  let killed = false
  const spawnImpl = () => {
    child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => { killed = true; return true }
    return child
  }
  const session = startCodexSession({
    cwd: process.cwd(),
    onEvent: (event) => events.push(event),
    stallOptions: clock.options,
    appServerGate: () => ({ enabled: false, version: null, reason: 'test exec path' }),
    spawnImpl,
  })

  session.sendTurn('keep a quiet exec transport alive')
  await waitFor(() => child != null)
  clock.advance(250)
  child.stdout.write(`${JSON.stringify({ type: 'token_count', usage: { input_tokens: 1 } })}\n`)
  clock.advance(250)

  assert.equal(killed, false, 'a valid native event must refresh liveness even when it renders no room row')
  assert.equal(events.some((event) => event.kind === 'error'), false)

  child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'thread-exec-liveness' })}\n`)
  child.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: {} })}\n`)
  child.stdout.end()
  child.emit('close', 0)
  await waitFor(() => events.some((event) => event.kind === 'result'))
  session.end()
})

test('Codex Max reasoning gets a longer bounded silence ceiling', async () => {
  const clock = fakeStallClock()
  const events = []
  const completions = new Map()
  const execLaunches = []
  let liveTurnId = null
  const spawnImpl = (_command, args) => {
    execLaunches.push(args)
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => true
    setImmediate(() => {
      child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'thread-max-silence' })}\n`)
      child.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: {} })}\n`)
      child.stdout.end()
      child.emit('close', 0)
    })
    return child
  }
  const session = startCodexSession({
    cwd: process.cwd(),
    model: 'gpt-5.6-sol',
    effort: 'max',
    onEvent: (event) => events.push(event),
    stallOptions: { ...clock.options, longReasoningForceStopMs: 900 },
    appServerGate: () => ({ enabled: true, version: '0.144.1', reason: null }),
    appServerFactory: () => ({
      async start() {},
      async startThread() { return 'thread-max-silence' },
      async startTurn() { liveTurnId = 'turn-max-silence'; return liveTurnId },
      waitForTurn(id) { return new Promise((resolve) => completions.set(id, resolve)) },
      end() { completions.get(liveTurnId)?.({ turn: { id: liveTurnId, status: 'interrupted', items: [] } }) },
    }),
    spawnImpl,
  })

  session.sendTurn('use Max reasoning')
  await waitFor(() => liveTurnId != null)
  clock.advance(101)
  clock.advance(200)

  assert.equal(session.turnActive, true, 'Max is not force-stopped at the ordinary ceiling')
  assert.equal(execLaunches.length, 0)
  assert.equal(events.some((event) => event.kind === 'error'), false)

  clock.advance(600)
  await waitFor(() => execLaunches.length === 1)
  assert.match(execLaunches[0].at(-1), /inspect the current workspace state/i)
  session.end()
})

test('Codex exec retries one MCP initialization failure before any native turn starts', async () => {
  const events = []
  const launches = []
  const spawnImpl = (_command, args) => {
    launches.push(args)
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => true
    setImmediate(() => {
      if (launches.length === 1) {
        child.stderr.write('timed out handshaking with MCP server after 29.999s\nthread/resume failed: Fatal error: Failed to initialize session\n')
        child.stdout.end()
        child.emit('close', 1)
        return
      }
      child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'thread-exec-init-retry' })}\n`)
      child.stdout.write(`${JSON.stringify({ type: 'turn.started' })}\n`)
      child.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: {} })}\n`)
      child.stdout.end()
      child.emit('close', 0)
    })
    return child
  }
  const session = startCodexSession({
    cwd: process.cwd(),
    resume: 'thread-exec-init-retry',
    onEvent: (event) => events.push(event),
    appServerGate: () => ({ enabled: false, version: null, reason: 'test exec path' }),
    spawnImpl,
  })

  session.sendTurn('survive the pre-turn MCP handshake race')
  await waitFor(() => events.some((event) => event.kind === 'result'))

  assert.equal(launches.length, 2, 'exactly one pre-turn initialization retry is allowed')
  assert.deepEqual(launches[1], launches[0], 'retry preserves the exact native invocation')
  assert.equal(events.filter((event) => event.kind === 'error').length, 0, 'transient pre-turn failure is not a terminal room error')
  assert.equal(events.filter((event) => event.kind === 'result').length, 1)
  session.end()
})

test('Codex exec pre-turn initialization recovery is bounded to one retry', async () => {
  const events = []
  let launches = 0
  const spawnImpl = () => {
    launches++
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => true
    setImmediate(() => {
      child.stderr.write('thread/resume failed: Fatal error: Failed to initialize session\n')
      child.stdout.end()
      child.emit('close', 1)
    })
    return child
  }
  const session = startCodexSession({
    cwd: process.cwd(),
    resume: 'thread-exec-init-bounded',
    onEvent: (event) => events.push(event),
    appServerGate: () => ({ enabled: false, version: null, reason: 'test exec path' }),
    spawnImpl,
  })

  session.sendTurn('fail initialization twice')
  await waitFor(() => events.some((event) => event.kind === 'error'))

  assert.equal(launches, 2)
  assert.equal(events.filter((event) => event.kind === 'error').length, 1, 'only the exhausted retry becomes terminal')
  assert.equal(events.filter((event) => event.kind === 'result').length, 0)
  session.end()
})

test('Codex exec never retries an initialization-looking exit after native turn delivery', async () => {
  const events = []
  let launches = 0
  const spawnImpl = () => {
    launches++
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => true
    setImmediate(() => {
      child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'thread-exec-delivered' })}\n`)
      child.stdout.write(`${JSON.stringify({ type: 'turn.started' })}\n`)
      child.stderr.write('timed out handshaking with MCP server after 29.999s\n')
      child.stdout.end()
      child.emit('close', 1)
    })
    return child
  }
  const session = startCodexSession({
    cwd: process.cwd(),
    resume: 'thread-exec-delivered',
    onEvent: (event) => events.push(event),
    appServerGate: () => ({ enabled: false, version: null, reason: 'test exec path' }),
    spawnImpl,
  })

  session.sendTurn('never replay after turn.started')
  await waitFor(() => events.some((event) => event.kind === 'error'))

  assert.equal(launches, 1)
  assert.equal(events.filter((event) => event.kind === 'error').length, 1)
  session.end()
})

test('Codex watchdog blocks automatic continuation while a tool is still in flight so a later human turn can run', async () => {
  const clock = fakeStallClock()
  const events = []
  const starts = []
  const completions = new Map()
  let execSpawned = 0
  const spawnImpl = () => {
    execSpawned++
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => true
    setImmediate(() => {
      child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'thread-after-giveup' })}\n`)
      child.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: {} })}\n`)
      child.stdout.end()
      child.emit('close', 0)
    })
    return child
  }
  let liveTurnId = null
  let factoryOptions
  const session = startCodexSession({
    cwd: process.cwd(),
    onEvent: (event) => events.push(event),
    stallOptions: clock.options,
    appServerGate: () => ({ enabled: true, version: '0.144.1', reason: null }),
    appServerFactory: (options) => {
      factoryOptions = options
      return ({
      async start() {},
      async startThread() { return 'thread-double-stall' },
      async startTurn() {
        liveTurnId = `turn-double-stall-${starts.length + 1}`
        starts.push(liveTurnId)
        return liveTurnId
      },
      waitForTurn(id) { return new Promise((resolve) => completions.set(id, resolve)) },
      async interrupt({ turnId }) {
        completions.get(turnId)?.({ turn: { id: turnId, status: 'interrupted', items: [] } })
        return {}
      },
      end() {
        if (liveTurnId) completions.get(liveTurnId)?.({ turn: { id: liveTurnId, status: 'interrupted', items: [] } })
      },
      })
    },
    spawnImpl,
  })

  session.sendTurn('stall after delivery')
  await waitFor(() => starts.length === 1)
  factoryOptions.onNotification('item/started', {
    threadId: 'thread-double-stall', turnId: liveTurnId,
    item: { id: 'live-command', type: 'commandExecution', command: 'npm test', status: 'inProgress' },
  })
  clock.advance(101)
  clock.advance(200)
  await waitFor(() => events.some((event) => event.kind === 'error' && /tool was still running/.test(event.message)))
  await waitFor(() => session.turnActive === false)
  assert.equal(starts.length, 1, 'the delivered prompt is never replayed')
  assert.equal(execSpawned, 0, 'no automatic continuation can overlap an uncertain tool')
  assert.equal(events.filter((event) => event.kind === 'result' && event.subtype === 'aborted').length, 1)

  assert.equal(session.sendTurn('later turn must run'), true)
  await waitFor(() => execSpawned === 1 && events.filter((event) => event.kind === 'result').length === 2)
  assert.equal(execSpawned, 1, 'the later human turn reaches exec instead of a wedged old chain')
  session.end()
})

test('Codex watchdog bounds a stalled recovery continuation and offers a model-switch retry without replaying again', async () => {
  const clock = fakeStallClock()
  const events = []
  const completions = new Map()
  const launches = []
  let liveTurnId = null
  const spawnImpl = (_command, args) => {
    launches.push(args)
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => { queueMicrotask(() => child.emit('close', null)); return true }
    return child
  }
  const session = startCodexSession({
    cwd: process.cwd(),
    onEvent: (event) => events.push(event),
    stallOptions: clock.options,
    appServerGate: () => ({ enabled: true, version: '0.144.1', reason: null }),
    appServerFactory: () => ({
      async start() {},
      async startThread() { return 'thread-bounded-recovery' },
      async startTurn() { liveTurnId = 'turn-bounded-recovery'; return liveTurnId },
      waitForTurn(id) { return new Promise((resolve) => completions.set(id, resolve)) },
      end() { completions.get(liveTurnId)?.({ turn: { id: liveTurnId, status: 'interrupted', items: [] } }) },
    }),
    spawnImpl,
  })

  session.sendTurn('perform the original task once')
  await waitFor(() => liveTurnId != null)
  clock.advance(101)
  clock.advance(200)
  await waitFor(() => launches.length === 1)
  assert.doesNotMatch(launches[0].at(-1), /perform the original task once/)

  clock.advance(101)
  clock.advance(200)
  await waitFor(() => events.some((event) => event.kind === 'error' && /another model/i.test(event.message || '')))
  await waitFor(() => session.turnActive === false)

  assert.equal(launches.length, 1, 'a recovery continuation is never auto-replayed')
  assert.equal(events.filter((event) => event.kind === 'result' && event.subtype === 'aborted').length, 2)
  assert.match(events.findLast((event) => event.kind === 'suggestion')?.text || '', /inspect partial work/i)
  session.end()
})

test('Codex watchdog excludes room permission wait time and rearms after the human answers', async () => {
  const clock = fakeStallClock()
  const events = []
  const interrupts = []
  let factoryOptions
  let completeTurn
  let answerPermission
  const session = startCodexSession({
    cwd: process.cwd(),
    onEvent: (event) => events.push(event),
    stallOptions: clock.options,
    requestPermission: () => new Promise((resolve) => { answerPermission = resolve }),
    appServerGate: () => ({ enabled: true, version: '0.144.1', reason: null }),
    appServerFactory: (options) => {
      factoryOptions = options
      return {
        async start() {},
        async startThread() { return 'thread-human-wait' },
        async startTurn() { return 'turn-human-wait' },
        waitForTurn() { return new Promise((resolve) => { completeTurn = resolve }) },
        async interrupt(params) { interrupts.push(params); return {} },
        end() {},
      }
    },
  })

  session.sendTurn('ask before changing anything')
  await waitFor(() => typeof completeTurn === 'function')
  const permission = factoryOptions.onServerRequest('item/commandExecution/requestApproval', {
    threadId: 'thread-human-wait', turnId: 'turn-human-wait', itemId: 'cmd-human', command: 'npm test', cwd: process.cwd(),
  })
  await waitFor(() => typeof answerPermission === 'function')
  clock.advance(1000)
  assert.equal(events.some((event) => event.kind === 'active-status' && /still active/.test(event.message || '')), false)
  assert.equal(interrupts.length, 0)

  answerPermission('allow')
  assert.deepEqual(await permission, { decision: 'accept' })
  clock.advance(101)
  assert.equal(events.filter((event) => event.kind === 'active-status' && /still active/.test(event.message || '')).length, 1, 'watchdog gets a fresh transient window after the answer')

  completeTurn({ turn: { id: 'turn-human-wait', status: 'completed', items: [] } })
  await waitFor(() => events.some((event) => event.kind === 'result'))
  session.end()
})

test('Codex watchdog recovers a silent cold App Server bootstrap through one exec fallback', async () => {
  const clock = fakeStallClock()
  const events = []
  let rejectStart
  let execSpawned = 0
  const spawnImpl = () => {
    execSpawned++
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => true
    setImmediate(() => {
      child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'thread-bootstrap-retry' })}\n`)
      child.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: {} })}\n`)
      child.stdout.end()
      child.emit('close', 0)
    })
    return child
  }
  const session = startCodexSession({
    cwd: process.cwd(),
    onEvent: (event) => events.push(event),
    stallOptions: clock.options,
    appServerGate: () => ({ enabled: true, version: '0.144.1', reason: null }),
    appServerFactory: () => ({
      start() { return new Promise((_resolve, reject) => { rejectStart = reject }) },
      end() { rejectStart?.(new Error('watchdog closed silent bootstrap')) },
    }),
    spawnImpl,
  })

  session.sendTurn('recover bootstrap')
  await waitFor(() => typeof rejectStart === 'function')
  clock.advance(101)
  clock.advance(200)
  await waitFor(() => execSpawned === 1 && events.some((event) => event.kind === 'result'))
  assert.equal(events.filter((event) => event.kind === 'active-status' && /still active/.test(event.message || '')).length, 1)
  assert.equal(events.filter((event) => event.kind === 'error' && /aborting the hung call/.test(event.message)).length, 1)
  assert.equal(events.filter((event) => event.kind === 'note' && /new connection/.test(event.text)).length, 1)
  assert.equal(execSpawned, 1)
  session.end()
})

test('session waits for native compact completion and preserves review and account commands', async () => {
  const events = []
  const calls = { compact: [], review: [], wait: [] }
  let completeReview
  let factoryOptions
  const appServerFactory = (options) => {
    factoryOptions = options
    return ({
    async start() {},
    async startThread() { return 'thread-commands' },
    async startReview(params) { calls.review.push(params); return { reviewThreadId: params.threadId, turn: { id: 'review-command' } } },
    waitForTurn(turnId) {
      calls.wait.push(turnId)
      if (turnId === 'compact-command') return Promise.resolve({ turn: { id: turnId, status: 'completed' } })
      return new Promise((resolve) => { completeReview = resolve })
    },
    async compact(params) {
      calls.compact.push(params)
      queueMicrotask(() => {
        factoryOptions.onNotification('turn/started', { threadId: params.threadId, turn: { id: 'compact-command', status: 'inProgress' } })
        factoryOptions.onNotification('thread/tokenUsage/updated', {
          threadId: params.threadId,
          turnId: 'compact-command',
          tokenUsage: {
            last: { totalTokens: 11_296, inputTokens: 10_000, cachedInputTokens: 0, outputTokens: 1_296, reasoningOutputTokens: 0 },
            total: { totalTokens: 50_000, inputTokens: 45_000, cachedInputTokens: 20_000, outputTokens: 5_000, reasoningOutputTokens: 0 },
            modelContextWindow: 258_400,
          },
        })
      })
      return {}
    },
    async accountUsage() { return { summary: { lifetimeTokens: 4200 } } },
    async accountRateLimits() { return { rateLimits: { primary: { usedPercent: 9 }, credits: { hasCredits: true, unlimited: false, balance: '12.50' } } } },
    end() {},
    })
  }
  const session = startCodexSession({
    cwd: process.cwd(),
    onEvent: (event) => events.push(event),
    appServerGate: () => ({ enabled: true, version: '0.144.1', reason: null }),
    appServerFactory,
  })

  session.sendTurn('/review base:main')
  await waitFor(() => calls.review.length === 1 && typeof completeReview === 'function')
  assert.deepEqual(calls.review[0].target, { type: 'baseBranch', branch: 'main' })
  completeReview({ turn: { id: 'review-command', status: 'completed', items: [] } })
  await waitFor(() => events.some((event) => event.kind === 'result'))

  // Stop is a persistent latch used to fence late provider output. A direct
  // /compact control must claim fresh work just like sendTurn does; otherwise
  // the real turn/started notification is discarded and the bridge falsely
  // falls back while native Codex continues compacting in the background.
  await session.abort()
  assert.equal(await session.compactContext(), true)
  assert.deepEqual(calls.compact, [{ threadId: 'thread-commands' }])
  assert.equal(calls.wait.at(-1), 'compact-command')
  assert.deepEqual(events.findLast((event) => event.kind === 'usage')?.ctx, {
    used: 11_296,
    max: 258_400,
    pct: 4,
    over: false,
    model: null,
  })
  assert.deepEqual(await session.accountUsage(), {
    usage: { summary: { lifetimeTokens: 4200 } },
    limits: { rateLimits: { primary: { usedPercent: 9 }, credits: { hasCredits: true, unlimited: false, balance: '12.50' } } },
  })
  session.end()
})

test('native compaction serializes an accepted human turn behind its App Server turn', async () => {
  const events = []
  const calls = { compact: 0, startTurn: 0 }
  let factoryOptions
  let finishCompact
  let finishTurn
  const appServerFactory = (options) => {
    factoryOptions = options
    return {
      async start() {},
      async startThread() { return 'thread-compact-race' },
      async compact() {
        calls.compact++
        queueMicrotask(() => {
          factoryOptions.onNotification('turn/started', {
            threadId: 'thread-compact-race',
            turn: { id: 'compact-race', status: 'inProgress' },
          })
        })
      },
      async startTurn() { calls.startTurn++; return 'turn-after-compact' },
      waitForTurn(turnId) {
        if (turnId === 'compact-race') return new Promise((resolve) => { finishCompact = resolve })
        return new Promise((resolve) => { finishTurn = resolve })
      },
      end() {},
    }
  }
  const session = startCodexSession({
    cwd: process.cwd(),
    onEvent: (event) => events.push(event),
    appServerGate: () => ({ enabled: true, version: '0.144.1', reason: null }),
    appServerFactory,
  })

  const compacting = session.compactContext()
  await waitFor(() => calls.compact === 1 && typeof finishCompact === 'function')
  assert.equal(session.sendTurn('continue after compaction'), true)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls.startTurn, 0, 'ordinary turn cannot overlap the native compaction turn')

  finishCompact({ turn: { id: 'compact-race', status: 'completed' } })
  assert.equal(await compacting, true)
  await waitFor(() => calls.startTurn === 1 && typeof finishTurn === 'function')
  finishTurn({ turn: { id: 'turn-after-compact', status: 'completed', items: [] } })
  await waitFor(() => events.some((event) => event.kind === 'result'))
  session.end()
})

test('fresh bypass Codex lanes enable request_user_input in Default collaboration mode without changing permissions', async () => {
  const events = []
  const calls = { startThread: [], startTurn: [] }
  let activeAtBoundary = null
  let completeTurn
  const appServerFactory = () => ({
    async start() {},
    async startThread(params) { calls.startThread.push(params); return 'thread-default-collab' },
    async startTurn(params) { calls.startTurn.push(params); return 'turn-default-collab' },
    waitForTurn() { return new Promise((resolve) => { completeTurn = resolve }) },
    end() {},
  })
  let session
  session = startCodexSession({
    cwd: process.cwd(),
    model: 'gpt-5.6-terra',
    effort: 'high',
    mode: 'bypassPermissions',
    onEvent: (event) => {
      events.push(event)
      if (event.kind === 'result' || event.kind === 'error') activeAtBoundary = session.turnActive
    },
    appServerGate: () => ({ enabled: true, version: '0.144.1', reason: null }),
    appServerFactory,
  })

  session.sendTurn('Ask me which database to use.')
  await waitFor(() => session.turnActive && typeof completeTurn === 'function')

  assert.equal(calls.startThread.length, 1)
  assert.equal(calls.startThread[0].sandbox, 'danger-full-access')
  assert.equal(calls.startThread[0].approvalPolicy, 'never')
  assert.equal(calls.startThread[0].config['features.default_mode_request_user_input'], true)
  assert.deepEqual(calls.startTurn[0].collaborationMode, {
    mode: 'default',
    settings: {
      model: 'gpt-5.6-terra',
      reasoning_effort: 'high',
      developer_instructions: null,
    },
  })
  assert.equal(calls.startTurn[0].approvalPolicy, 'never')

  completeTurn({ turn: { id: 'turn-default-collab', status: 'completed', items: [] } })
  await waitFor(() => events.some((event) => event.kind === 'result'))
  assert.equal(activeAtBoundary, false, 'the bridge must observe the falling busy edge with the terminal result')
  session.end()
})

test('Codex Fast mode reaches App Server startup, thread, and turn without changing model effort', async () => {
  const events = []
  const calls = { serverArgs: null, startThread: null, startTurn: null }
  let completeTurn
  const session = startCodexSession({
    cwd: process.cwd(),
    model: 'gpt-5.6-sol',
    models: [{ value: 'gpt-5.6-sol', reasoningEfforts: ['high'], serviceTiers: ['fast'] }],
    effort: 'high',
    serviceTier: 'default',
    onEvent: (event) => events.push(event),
    appServerGate: () => ({ enabled: true, version: '0.149.1', reason: null }),
    appServerFactory: ({ args }) => {
      calls.serverArgs = args
      return {
        async start() {},
        async startThread(params) { calls.startThread = params; return 'thread-fast' },
        async startTurn(params) { calls.startTurn = params; return 'turn-fast' },
        waitForTurn() { return new Promise((resolve) => { completeTurn = resolve }) },
        end() {},
      }
    },
  })

  assert.equal(session.supportsFastMode, true)
  assert.equal(session.setServiceTier('fast'), true)
  assert.equal(session.serviceTier, 'fast')
  session.sendTurn('Use the faster service tier.')
  await waitFor(() => typeof completeTurn === 'function')
  assert.ok(calls.serverArgs.includes('service_tier="fast"'))
  assert.ok(calls.serverArgs.includes('features.fast_mode=true'))
  assert.equal(calls.startThread.serviceTier, 'priority')
  assert.equal(calls.startTurn.serviceTier, 'priority')
  assert.equal(calls.startTurn.model, 'gpt-5.6-sol')
  assert.equal(calls.startTurn.effort, 'high')
  completeTurn({ turn: { id: 'turn-fast', status: 'completed', items: [] } })
  await waitFor(() => events.some((event) => event.kind === 'result'))
  session.end()
})

test('Codex Fast mode rejects unsupported models and falls back to Standard after a model switch', () => {
  const session = startCodexSession({
    cwd: process.cwd(),
    model: 'gpt-fast',
    models: [
      { value: 'gpt-fast', reasoningEfforts: ['high'], serviceTiers: ['fast'] },
      { value: 'gpt-standard', reasoningEfforts: ['high'], serviceTiers: [] },
    ],
    serviceTier: 'fast',
    appServerGate: () => ({ enabled: false, version: null, reason: 'test' }),
    spawnImpl: () => { throw new Error('must not spawn') },
  })

  assert.equal(session.serviceTier, 'fast')
  assert.equal(session.setModel('gpt-6-astra'), false)
  assert.equal(session.supportsFastMode, true)
  assert.equal(session.serviceTier, 'fast')
  assert.equal(session.setModel('gpt-standard'), true)
  assert.equal(session.supportsFastMode, false)
  assert.equal(session.serviceTier, 'default')
  assert.equal(session.setServiceTier('fast'), false)
  session.end()

  const unsupportedAtStart = startCodexSession({
    cwd: process.cwd(),
    model: 'gpt-standard',
    models: [{ value: 'gpt-standard', reasoningEfforts: ['high'], serviceTiers: [] }],
    serviceTier: 'fast',
    appServerGate: () => ({ enabled: false, version: null, reason: 'test' }),
    spawnImpl: () => { throw new Error('must not spawn') },
  })
  assert.equal(unsupportedAtStart.serviceTier, 'default')
  unsupportedAtStart.end()
})

test('Ultra passes through natively without adding an effort-specific Cascade prompt', async () => {
  const events = []
  const calls = []
  let completeTurn
  const models = [
    { value: 'gpt-5.6-terra', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  ]
  const session = startCodexSession({
    cwd: process.cwd(),
    model: 'gpt-5.6-terra',
    models,
    effort: 'ultra',
    mode: 'bypassPermissions',
    onEvent: (event) => events.push(event),
    appServerGate: () => ({ enabled: true, version: '0.146.0', reason: null }),
    appServerFactory: () => ({
      async start() {},
      async startThread() { return 'thread-ultra' },
      async startTurn(params) { calls.push(params); return 'turn-ultra' },
      waitForTurn() { return new Promise((resolve) => { completeTurn = resolve }) },
      end() {},
    }),
  })

  session.sendTurn('Build the feature.')
  await waitFor(() => calls.length === 1 && typeof completeTurn === 'function')
  assert.equal(calls[0].effort, 'ultra')
  assert.equal(calls[0].collaborationMode.settings.reasoning_effort, 'ultra')
  assert.doesNotMatch(calls[0].input, /CODEX ULTRA IN thinkpool/)
  assert.match(JSON.stringify(calls[0]), /"effort":"ultra"/)

  completeTurn({ turn: { id: 'turn-ultra', status: 'completed', items: [] } })
  await waitFor(() => events.some((event) => event.kind === 'result'))
  session.end()
})

test('switching an Ultra Codex terminal to a non-Ultra model falls back to Max', async () => {
  const events = []
  const models = [
    { value: 'gpt-5.6-terra', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    { value: 'gpt-5.6-luna', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  ]
  const session = startCodexSession({
    cwd: process.cwd(),
    model: 'gpt-5.6-terra',
    models,
    effort: 'ultra',
    onEvent: (event) => events.push(event),
    appServerGate: () => ({ enabled: false, version: null, reason: 'test' }),
    spawnImpl: () => { throw new Error('must not spawn') },
  })

  assert.equal(session.setModel('gpt-5.6-luna'), true)
  assert.equal(events.some((event) => event.kind === 'effort' && event.level === 'max'), true)
  assert.equal(session.setEffort('ultra'), false)
  session.end()
})

test('the first App Server turn waits for thinkpool MCP readiness', async () => {
  const events = []
  const calls = { startThread: 0, waitForMcpServer: [], startTurn: 0 }
  let releaseMcp
  let completeTurn
  const session = startCodexSession({
    cwd: process.cwd(),
    mode: 'bypassPermissions',
    onEvent: (event) => events.push(event),
    mcpServers: { thinkpool: { instance: {} } },
    mcpHttpFactory: async () => ({ url: 'http://127.0.0.1:1234/mcp/room', async close() {} }),
    appServerGate: () => ({ enabled: true, version: '0.144.1', reason: null }),
    appServerFactory: () => ({
      async start() {},
      async startThread() { calls.startThread++; return 'thread-mcp-race' },
      waitForMcpServer(params) {
        calls.waitForMcpServer.push(params)
        return new Promise((resolve) => { releaseMcp = resolve })
      },
      async startTurn() { calls.startTurn++; return 'turn-after-mcp' },
      waitForTurn() { return new Promise((resolve) => { completeTurn = resolve }) },
      end() {},
    }),
  })

  session.sendTurn('inspect the sibling')
  await waitFor(() => calls.startThread === 1 && typeof releaseMcp === 'function')
  assert.equal(calls.startTurn, 0, 'the model turn must not snapshot tools before thinkpool MCP is ready')
  assert.deepEqual(calls.waitForMcpServer, [{ threadId: 'thread-mcp-race', name: 'thinkpool' }])

  releaseMcp({ status: 'ready' })
  await waitFor(() => calls.startTurn === 1 && typeof completeTurn === 'function')
  completeTurn({ turn: { id: 'turn-after-mcp', status: 'completed', items: [] } })
  await waitFor(() => events.some((event) => event.kind === 'result'))
  session.end()
})

test('failed App Server turns publish the falling busy edge with the error boundary', async () => {
  const events = []
  let completeTurn
  let activeAtBoundary = null
  let session
  session = startCodexSession({
    cwd: process.cwd(),
    onEvent: (event) => {
      events.push(event)
      if (event.kind === 'result' || event.kind === 'error') activeAtBoundary = session.turnActive
    },
    appServerGate: () => ({ enabled: true, version: '0.144.1', reason: null }),
    appServerFactory: () => ({
      async start() {},
      async startThread() { return 'thread-failed' },
      async startTurn() { return 'turn-failed' },
      waitForTurn() { return new Promise((resolve) => { completeTurn = resolve }) },
      end() {},
    }),
  })

  session.sendTurn('fail cleanly')
  await waitFor(() => session.turnActive && typeof completeTurn === 'function')
  completeTurn({ turn: { id: 'turn-failed', status: 'failed', error: { message: 'model failed' }, items: [] } })
  await waitFor(() => events.some((event) => event.kind === 'error'))

  assert.equal(activeAtBoundary, false)
  assert.match(events.find((event) => event.kind === 'error').message, /model failed/)
  session.end()
})

test('client timeouts are delivery-uncertain, explicit RPC errors are retry-safe, and end rejects waiters', async () => {
  let closeCount = 0
  const server = fakeStdioServer((message, send) => {
    if (message.method === 'initialize') send({ id: message.id, result: {} })
    else if (message.method === 'turn/steer') send({ id: message.id, error: { code: -32602, message: 'wrong active turn' } })
  })
  const client = new CodexAppServerClient({ cwd: '/repo', env: {}, spawnImpl: server.spawnImpl, controlTimeoutMs: 5, onClose: () => { closeCount++ } })
  await client.start()
  await assert.rejects(client.steer({ threadId: 't', turnId: 'old', input: 'x' }), (error) => error.delivery === 'rejected' && error.code === -32602)
  await assert.rejects(client.interrupt({ threadId: 't', turnId: 'live' }), (error) => error.delivery === 'unknown' && /timed out/.test(error.message))
  const waiting = client.waitForTurn('turn-live')
  client.end()
  await assert.rejects(waiting, /ended/)
  client.end()
  assert.equal(closeCount, 1)
})

test('unsupported server requests fail closed and a late reply after end is harmless', async () => {
  const server = fakeStdioServer((message, send) => {
    if (message.method === 'initialize') send({ id: message.id, result: {} })
  })
  const client = new CodexAppServerClient({ cwd: '/repo', env: {}, spawnImpl: server.spawnImpl })
  await client.start()
  server.send({ id: 'unknown-1', method: 'item/tool/call', params: {} })
  await waitFor(() => server.outgoing.some((message) => message.id === 'unknown-1'))
  assert.match(server.outgoing.find((message) => message.id === 'unknown-1').error.message, /Unsupported/)
  client.end()
  assert.doesNotThrow(() => server.send({ id: 999, result: {} }))
})

test('failed App Server initialization falls back once to codex exec before a turn without transcript noise', async () => {
  const events = []
  let execSpawned = 0
  let activeAtBoundary = null
  const spawnImpl = (_command, args) => {
    execSpawned++
    assert.ok(args.indexOf('exec') > args.indexOf('--dangerously-bypass-hook-trust'))
    assert.deepEqual(args.slice(-4, -1), ['--image', '/tmp/fallback.png', '--'])
    assert.match(args.at(-1), /^<thinkpool-context>[\s\S]*<\/thinkpool-context>\n\nfallback$/)
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => true
    setImmediate(() => {
      child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'thread-exec' })}\n`)
      child.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: {} })}\n`)
      child.stdout.end()
      child.emit('close', 0)
    })
    return child
  }
  let session
  session = startCodexSession({
    cwd: process.cwd(),
    onEvent: (event) => {
      events.push(event)
      if (event.kind === 'result' || event.kind === 'error') activeAtBoundary = session.turnActive
    },
    appServerGate: () => ({ enabled: true, version: '0.144.1', reason: null }),
    appServerFactory: () => ({ async start() { throw new Error('no protocol') }, end() {} }),
    spawnImpl,
  })
  session.sendTurn('fallback', { images: ['/tmp/fallback.png'] })
  await waitFor(() => events.some((event) => event.kind === 'result'))
  assert.equal(session.canSteer, false)
  assert.equal(execSpawned, 1)
  assert.equal(events.some((event) => event.kind === 'note' && event.text.includes('using codex exec')), false)
  assert.equal(activeAtBoundary, false, 'exec completion must publish busy:false before its result')
  session.end()
})

test('an empty interrupted rollout starts fresh before App Server or exec can reject its thread id', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-codex-empty-resume-'))
  const dir = path.join(home, 'sessions', '2026', '07', '14')
  fs.mkdirSync(dir, { recursive: true })
  const staleThread = '019f61a9-f03d-7d90-be2d-65bec6ee5c7c'
  fs.writeFileSync(path.join(dir, `rollout-test-${staleThread}.jsonl`), '')

  const events = []
  const starts = []
  let completeTurn
  const session = startCodexSession({
    cwd: process.cwd(),
    resume: staleThread,
    env: { CODEX_HOME: home },
    onEvent: (event) => events.push(event),
    appServerGate: () => ({ enabled: true, version: '0.144.1', reason: null }),
    appServerFactory: () => ({
      async start() {},
      async startThread(params) { starts.push(params); return 'thread-fresh' },
      async startTurn() { return 'turn-fresh' },
      waitForTurn() { return new Promise((resolve) => { completeTurn = resolve }) },
      end() {},
    }),
  })

  session.sendTurn('continue safely')
  await waitFor(() => session.turnActive && typeof completeTurn === 'function')
  assert.equal(starts[0].threadId, null)
  assert.equal(session.sessionId, 'thread-fresh')
  assert.equal(events.some((event) => event.kind === 'note' && /no resumable context/i.test(event.text)), true)
  assert.equal(events.some((event) => event.kind === 'note' && /using codex exec/i.test(event.text)), false)

  completeTurn({ turn: { id: 'turn-fresh', status: 'completed', items: [] } })
  await waitFor(() => events.some((event) => event.kind === 'result'))
  session.end()
  fs.rmSync(home, { recursive: true, force: true })
})
