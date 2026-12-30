import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { buildCodexExecArgs, buildCodexPrompt, CODEX_ROOM_CASCADE_REMINDER, codexConfigForMode, codexDefaultCollaborationMode, codexExtraWritableDirsForMode, codexModelSupportsFastMode, codexModelsFromNativeList, codexOneShot, codexPublishAccess, codexThreadCanResume, codexUsageSnapshotFromAppServer, codexWritableDirsForSandbox, defaultModeForRuntime, loadCodexModelCatalog, normalizeCodexSandbox, normalizeCodexServiceTier, readCodexDefaultModel, readCodexDefaultServiceTier, readCodexModels, readCodexThreadUsage, startCodexSession } from './codex-session.mjs'
import { CODEX_THINKPOOL_FIRST_TURN_PREAMBLE, THINKPOOL_CASCADE_RULE, THINKPOOL_DESIGN_DELIVERY_RULE, THINKPOOL_RUNTIME_SALIENCE_REMINDER, THINKPOOL_RUNTIME_TURN_REMINDER, THINKPOOL_WORKER_COMPLETION_REMINDER } from './thinkpool-room-prompt.mjs'
import { codexCatastrophicHookCliArgs } from './catastrophic-command-guard.mjs'

test('the low-level Codex exec builder fails safe to workspace-write when no room mode is supplied', () => {
  assert.deepEqual(buildCodexExecArgs({ prompt: 'hello' }), [
    ...codexCatastrophicHookCliArgs(),
    'exec', '--json', '--sandbox', 'workspace-write', '--skip-git-repo-check',
    '-c', 'approval_policy="untrusted"', 'hello',
  ])
})

test('voice cleanup Codex one-shot is ephemeral, isolated, read-only, and returns only the final message', async () => {
  let invocation
  let isolatedCwd
  const spawnImpl = (command, args, options) => {
    invocation = { command, args, options }
    isolatedCwd = options.cwd
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => true
    queueMicrotask(() => {
      child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'ephemeral' })}\n`)
      child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'private' } })}\n`)
      child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '{"title":"Brief"}' } })}\n`)
      child.stdout.end()
      child.stderr.end()
      child.emit('close', 0)
    })
    return child
  }

  const output = await codexOneShot({
    prompt: 'Return JSON only.',
    model: 'gpt-5.6-sol',
    timeoutMs: 1_000,
    outputSchema: { type: 'object' },
    spawnImpl,
  })

  assert.equal(output, '{"title":"Brief"}')
  assert.equal(invocation.command, 'codex')
  assert.ok(invocation.args.includes('--ephemeral'))
  assert.ok(invocation.args.includes('--ignore-rules'))
  assert.ok(invocation.args.includes('read-only'))
  assert.ok(invocation.args.includes('approval_policy="never"'))
  assert.ok(invocation.args.includes('model_reasoning_effort="low"'))
  assert.ok(invocation.args.includes('gpt-5.6-sol'))
  assert.ok(invocation.args.includes('--output-schema'))
  assert.equal(invocation.args.at(-1), 'Return JSON only.')
  assert.deepEqual(invocation.options.stdio, ['ignore', 'pipe', 'pipe'])
  assert.equal(fs.existsSync(isolatedCwd), false)
})

test('thinking power maps to Codex native model_reasoning_effort', () => {
  const args = buildCodexExecArgs({ effort: 'xhigh', prompt: 'think' })
  assert.ok(args.includes('model_reasoning_effort="xhigh"'))
  const ultra = buildCodexExecArgs({ effort: 'ultra', prompt: 'think' })
  assert.ok(ultra.includes('model_reasoning_effort="ultra"'))
})

test('Fast mode maps to Codex service-tier config without changing the model or reasoning effort', () => {
  const fast = buildCodexExecArgs({ model: 'gpt-5.6-sol', serviceTier: 'fast', effort: 'max', prompt: 'ship' })
  assert.ok(fast.includes('service_tier="fast"'))
  assert.ok(fast.includes('features.fast_mode=true'))
  assert.ok(fast.includes('model_reasoning_effort="max"'))
  assert.ok(fast.includes('gpt-5.6-sol'))
  const standard = buildCodexExecArgs({ serviceTier: 'default', prompt: 'ship' })
  assert.ok(standard.includes('service_tier="default"'))
  assert.equal(standard.includes('features.fast_mode=true'), false)
})

test('fresh worktree lanes can write shared git metadata and use a writable npm cache', () => {
  const access = codexPublishAccess({
    cwd: '/work/repo-wt',
    env: { HOME: '/home/max' },
    tmpdir: '/tmp',
    execFile: () => '/work/repo/.git\n',
  })
  assert.deepEqual(access.writableDirs, ['/work/repo/.git'])
  assert.equal(access.env.NPM_CONFIG_CACHE, '/tmp/thinkpool-npm-cache')
  assert.equal(access.env.HOME, '/home/max')
  const args = buildCodexExecArgs({ sandbox: 'workspace-write', writableDirs: access.writableDirs, prompt: 'publish' })
  assert.deepEqual(args.slice(-3), ['--add-dir', '/work/repo/.git', 'publish'])
})

test('resumed lanes do not pass fresh-only --add-dir', () => {
  const args = buildCodexExecArgs({ sessionId: 'thread-123', writableDirs: ['/work/repo/.git'], prompt: 'publish' })
  assert.equal(args.includes('--add-dir'), false)
})

test('later turns resume the captured lane thread, never process-global --last', () => {
  const args = buildCodexExecArgs({
    sessionId: '019f56d6-fc65-75a0-bcd6-832197c7d1b0',
    model: 'gpt-5.6-sol',
    prompt: 'continue',
  })
  assert.equal(args.includes('--last'), false)
  assert.deepEqual(args, [
    ...codexCatastrophicHookCliArgs(),
    'exec', 'resume', '--json', '--skip-git-repo-check',
    '-c', 'sandbox_mode="workspace-write"',
    '-m', 'gpt-5.6-sol', '-c', 'approval_policy="untrusted"',
    '019f56d6-fc65-75a0-bcd6-832197c7d1b0', 'continue',
  ])
})

test('resumed bypass lanes keep full access for room tools, Git metadata, network, and child processes', () => {
  const args = buildCodexExecArgs({
    sessionId: 'thread-123',
    sandbox: 'danger-full-access',
    approvalPolicy: 'never',
    prompt: 'continue',
  })
  const bypassAt = args.indexOf('--dangerously-bypass-approvals-and-sandbox')
  assert.ok(bypassAt >= 0)
  assert.ok(bypassAt < args.indexOf('thread-123'))
  assert.equal(args.includes('--sandbox'), false)
  assert.equal(args.some((x) => String(x).includes('sandbox_mode=')), false)
  assert.ok(args.includes('approval_policy="never"'))
})

test('resumed restricted lanes explicitly retain their selected sandbox', () => {
  for (const sandbox of ['workspace-write', 'read-only']) {
    const args = buildCodexExecArgs({ sessionId: 'thread-123', sandbox, prompt: 'continue' })
    assert.ok(args.includes(`sandbox_mode="${sandbox}"`))
    assert.equal(args.includes('--dangerously-bypass-approvals-and-sandbox'), false)
  }
})

test('native images are terminated before the prompt on fresh exec turns', () => {
  const args = buildCodexExecArgs({
    images: ['/tmp/one.png', 'relative.png', '/tmp/two.jpg'],
    prompt: 'inspect these',
  })
  assert.deepEqual(args.slice(-6), ['--image', '/tmp/one.png', '--image', '/tmp/two.jpg', '--', 'inspect these'])
})

test('native images are terminated before the thread id and prompt on resumed turns', () => {
  const args = buildCodexExecArgs({
    sessionId: 'thread-123',
    images: ['/tmp/screen.png'],
    prompt: 'continue',
  })
  assert.deepEqual(args.slice(-5), ['--image', '/tmp/screen.png', '--', 'thread-123', 'continue'])
})

test('sandbox allowlist includes the explicit full-access mode and rejects unknown values', () => {
  assert.equal(normalizeCodexSandbox('read-only'), 'read-only')
  assert.equal(normalizeCodexSandbox('workspace-write'), 'workspace-write')
  assert.equal(normalizeCodexSandbox('danger-full-access'), 'danger-full-access')
  assert.equal(normalizeCodexSandbox('anything-else'), 'workspace-write')
})

test('thinkpool terminal modes map to Codex sandbox and approval policy', () => {
  assert.deepEqual(codexConfigForMode('default'), { sandbox: 'workspace-write', approvalPolicy: 'untrusted' })
  assert.deepEqual(codexConfigForMode('acceptEdits'), { sandbox: 'workspace-write', approvalPolicy: 'on-request' })
  assert.deepEqual(codexConfigForMode('plan'), { sandbox: 'read-only', approvalPolicy: 'never' })
  assert.deepEqual(codexConfigForMode('review'), { sandbox: 'read-only', approvalPolicy: 'never' })
  assert.deepEqual(codexConfigForMode('bypassPermissions'), { sandbox: 'danger-full-access', approvalPolicy: 'never' })
  assert.deepEqual(codexConfigForMode('garbage'), codexConfigForMode('default'))
})

test('Codex Default collaboration mode keeps model and effort separate from thinkpool permissions', () => {
  assert.deepEqual(codexDefaultCollaborationMode('gpt-5.6-terra', 'high'), {
    mode: 'default',
    settings: {
      model: 'gpt-5.6-terra',
      reasoning_effort: 'high',
      developer_instructions: null,
    },
  })
  assert.equal(codexDefaultCollaborationMode('gpt-5.6-terra', 'ultra').settings.reasoning_effort, 'ultra')
  assert.equal(codexDefaultCollaborationMode(null, 'high'), null)
})

test('a freshly-opened Codex terminal defaults to bypassPermissions (not workspace-write)', () => {
  // codex workspace-write has no network → a default-mode codex terminal can't
  // fetch/advance/ship. bypass gives it parity with Claude lanes out-of-the-box.
  assert.equal(defaultModeForRuntime('codex'), 'bypassPermissions')
  assert.equal(defaultModeForRuntime('claude'), 'bypassPermissions')
  // the default mode must actually unlock network + write (the whole point):
  assert.equal(codexConfigForMode(defaultModeForRuntime('codex')).sandbox, 'danger-full-access')
})

test('an accepted Codex turn claims busy synchronously and Stop closes a cold bootstrap', async () => {
  let releaseStart
  const events = []
  const fakeAppServer = {
    alive: true,
    start: () => new Promise((resolve) => { releaseStart = resolve }),
    startThread: async () => 'thread-cold',
    startTurn: async () => 'turn-cold',
    waitForTurn: async () => ({ turn: { status: 'completed' } }),
    end() {},
  }
  const session = startCodexSession({
    cwd: process.cwd(),
    onEvent: (event) => events.push(event),
    appServerGate: () => ({ enabled: true }),
    appServerFactory: () => fakeAppServer,
  })

  assert.equal(session.sendTurn('pooled work'), true)
  assert.equal(session.turnActive, true, 'busy is visible before App Server startup resolves')
  const aborting = session.abort()
  assert.equal(session.turnActive, false, 'Stop settles the accepted bootstrap immediately')
  assert.equal(events.filter((event) => event.kind === 'result' && event.subtype === 'aborted').length, 1)

  await aborting
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(releaseStart, undefined, 'Stop before pump entry never launches App Server')
  assert.equal(events.some((event) => event.kind === 'error'), false)
  session.end()
})

test('Codex parking retires App Server and resumes the same thread on follow-up', async () => {
  const events = []
  const starts = []
  const servers = []
  const appServerFactory = (options) => {
    const id = servers.length + 1
    const server = {
      id,
      alive: true,
      async start() {},
      async startThread(params) {
        starts.push({ server: id, threadId: params.threadId })
        return params.threadId || 'codex-park-thread'
      },
      async startTurn() { return `turn-${id}` },
      async waitForTurn() { return { turn: { status: 'completed' } } },
      end() {
        this.alive = false
        options.onClose?.(new Error('intentional test retirement'))
      },
    }
    servers.push(server)
    return server
  }
  const session = startCodexSession({
    cwd: process.cwd(),
    onEvent: (event) => events.push(event),
    appServerGate: () => ({ enabled: true }),
    appServerFactory,
    spawnImpl: () => { throw new Error('parking must not disable App Server fallback') },
  })
  try {
    session.sendTurn('first worker turn')
    while (events.filter((event) => event.kind === 'result').length < 1) await new Promise((resolve) => setImmediate(resolve))
    assert.equal(session.started, true)
    assert.equal(await session.park(), true)
    assert.equal(session.started, false)
    assert.equal(servers[0].alive, false)

    session.sendTurn('follow-up worker turn')
    while (events.filter((event) => event.kind === 'result').length < 2) await new Promise((resolve) => setImmediate(resolve))
    assert.equal(servers.length, 2)
    assert.deepEqual(starts, [
      { server: 1, threadId: null },
      { server: 2, threadId: 'codex-park-thread' },
    ])
  } finally { session.end() }
})

test('Codex Stop interrupts a native turn whose id arrives after the room boundary closed', async () => {
  let releaseTurn
  let startRequested = false
  const interruptions = []
  const events = []
  const fakeAppServer = {
    alive: true,
    start: async () => {},
    startThread: async () => 'thread-starting',
    startTurn: () => {
      startRequested = true
      return new Promise((resolve) => { releaseTurn = resolve })
    },
    interrupt: async (request) => { interruptions.push(request) },
    waitForTurn: async () => { throw new Error('a stopped starting turn must not be awaited') },
    end() {},
  }
  const session = startCodexSession({
    cwd: process.cwd(),
    onEvent: (event) => events.push(event),
    appServerGate: () => ({ enabled: true }),
    appServerFactory: () => fakeAppServer,
  })

  session.sendTurn('stop me while startTurn is pending')
  while (!startRequested) await new Promise((resolve) => setImmediate(resolve))
  const aborting = session.abort()
  releaseTurn('turn-late')
  await aborting
  await new Promise((resolve) => setImmediate(resolve))

  assert.deepEqual(interruptions, [{ threadId: 'thread-starting', turnId: 'turn-late' }])
  assert.equal(events.filter((event) => event.kind === 'result' && event.subtype === 'aborted').length, 1)
  assert.equal(events.some((event) => event.kind === 'error'), false)
  session.end()
})

test('read-only Codex roles never receive the shared git writable root', () => {
  assert.deepEqual(codexWritableDirsForSandbox('read-only', ['/repo/.git']), [])
  assert.deepEqual(codexWritableDirsForSandbox('workspace-write', ['/repo/.git']), ['/repo/.git'])
})

test('review sandbox is structurally read-only and never adds a writable root', () => {
  const cfg = codexConfigForMode('review')
  assert.deepEqual(codexExtraWritableDirsForMode('review', cfg.sandbox, ['/repo/.git']), [])
  const args = buildCodexExecArgs({ sandbox: cfg.sandbox, approvalPolicy: cfg.approvalPolicy, writableDirs: codexExtraWritableDirsForMode('review', cfg.sandbox, ['/repo/.git']), prompt: 'review' })
  assert.ok(args.includes('read-only'))
  assert.equal(args.includes('workspace-write'), false)
  assert.ok(args.includes('approval_policy="never"'))
  assert.equal(args.includes('--add-dir'), false)
})

test('default model comes only from top-level Codex config', () => {
  const fsImpl = { readFileSync: () => `model = "gpt-5.6-sol"\n[profiles.fast]\nmodel = "gpt-mini"\n` }
  assert.equal(readCodexDefaultModel({ home: '/fake', fsImpl }), 'gpt-5.6-sol')
})

test('missing or profile-only Codex model stays unknown', () => {
  const profileOnly = { readFileSync: () => `[profiles.fast]\nmodel = "gpt-mini"\n` }
  const missing = { readFileSync: () => { throw new Error('missing') } }
  assert.equal(readCodexDefaultModel({ home: '/fake', fsImpl: profileOnly }), null)
  assert.equal(readCodexDefaultModel({ home: '/fake', fsImpl: missing }), null)
})

test('Codex service-tier config normalizes the native priority name to Fast mode', () => {
  assert.equal(normalizeCodexServiceTier('priority'), 'fast')
  assert.equal(normalizeCodexServiceTier('fast'), 'fast')
  assert.equal(normalizeCodexServiceTier('default'), 'default')
  assert.equal(normalizeCodexServiceTier('flex'), null)
  const fast = { readFileSync: () => 'service_tier = "fast"\n[profiles.standard]\nservice_tier = "default"\n' }
  const profileOnly = { readFileSync: () => '[profiles.fast]\nservice_tier = "fast"\n' }
  assert.equal(readCodexDefaultServiceTier({ home: '/fake', fsImpl: fast }), 'fast')
  assert.equal(readCodexDefaultServiceTier({ home: '/fake', fsImpl: profileOnly }), null)
})

test('Codex model picker mirrors the visible native account catalog in provider order', () => {
  const fsImpl = { readFileSync: () => JSON.stringify({ models: [
    { slug: 'hidden', display_name: 'Hidden', visibility: 'hide', priority: 0 },
    { slug: 'gpt-fast', display_name: 'GPT Fast', description: 'Fast', visibility: 'list', priority: 2, supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }], service_tiers: [{ id: 'priority' }] },
    { slug: 'gpt-best', display_name: 'GPT Best', description: 'Best', visibility: 'list', priority: 1, supported_reasoning_levels: [{ effort: 'max' }, { effort: 'ultra' }], service_tiers: [] },
  ] }) }
  assert.deepEqual(readCodexModels({ home: '/fake', fsImpl }), [
    { value: 'gpt-best', displayName: 'GPT Best', description: 'Best', reasoningEfforts: ['max', 'ultra'], serviceTiers: [] },
    { value: 'gpt-fast', displayName: 'GPT Fast', description: 'Fast', reasoningEfforts: ['low', 'high'], serviceTiers: ['fast'] },
  ])
  const models = readCodexModels({ home: '/fake', fsImpl })
  assert.equal(codexModelSupportsFastMode({ models, model: 'gpt-fast' }), true)
  assert.equal(codexModelSupportsFastMode({ models, model: 'gpt-best' }), false)
})

test('Codex Astra is selectable only when the native account catalog advertises it', () => {
  const fsImpl = { readFileSync: () => JSON.stringify({ models: [
    { slug: 'gpt-6-astra', display_name: 'GPT-6 Astra', description: 'Native rollout', visibility: 'list', priority: 1, supported_reasoning_levels: [{ effort: 'low' }, { effort: 'ultra' }], service_tiers: [{ id: 'priority' }] },
    { slug: 'gpt-5.6-sol', display_name: 'GPT-5.6-Sol', visibility: 'list', priority: 2 },
  ] }) }
  const models = readCodexModels({ home: '/fake', fsImpl })
  assert.equal(models.filter((model) => model.value === 'gpt-6-astra').length, 1)
  assert.deepEqual(models[0], {
    value: 'gpt-6-astra',
    displayName: 'GPT-6 Astra',
    description: 'Native rollout',
    reasoningEfforts: ['low', 'ultra'],
    serviceTiers: ['fast'],
  })
  assert.equal(codexModelSupportsFastMode({ models, model: 'gpt-6-astra' }), true)
})

test('Codex model picker invents no models before the local account catalog exists', () => {
  const models = readCodexModels({ home: '/missing', fsImpl: { readFileSync: () => { throw new Error('missing') } } })
  assert.deepEqual(models, [])
})

test('live Codex model/list outranks a stale disk cache for every lane', async () => {
  let ended = 0
  let requests = 0
  const result = await loadCodexModelCatalog({
    cwd: '/repo',
    env: {},
    home: '/fake',
    fsImpl: { readFileSync: () => JSON.stringify({ models: [
      { slug: 'gpt-5.6-terra', display_name: 'GPT-5.6-Terra', visibility: 'list' },
    ] }) },
    appServerFactory: () => ({
      start: async () => {},
      request: async (method, params) => {
        requests++
        assert.equal(method, 'model/list')
        assert.deepEqual(params, { includeHidden: false })
        return { data: [
          { model: 'gpt-6-astra', displayName: 'GPT-6-Astra', description: 'Native rollout', hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'ultra' }], additionalSpeedTiers: [{ id: 'priority' }] },
          { model: 'hidden', displayName: 'Hidden', hidden: true },
        ] }
      },
      end: () => { ended++ },
    }),
    settleMs: 0,
  })
  assert.equal(result.source, 'model/list')
  assert.deepEqual(result.models, [{
    value: 'gpt-6-astra',
    displayName: 'GPT-6-Astra',
    description: 'Native rollout',
    reasoningEfforts: ['low', 'ultra'],
    serviceTiers: ['fast'],
  }])
  assert.equal(ended, 1)
  assert.equal(requests, 3)
  assert.deepEqual(codexModelsFromNativeList([{ model: 'gpt-6-astra', hidden: false }])[0].reasoningEfforts, [])
})

test('Codex catalog waits for a late native rollout before restoring lanes', async () => {
  let requests = 0
  const result = await loadCodexModelCatalog({
    cwd: '/repo',
    env: {},
    home: '/fake',
    fsImpl: { readFileSync: () => JSON.stringify({ models: [
      { slug: 'gpt-5.6-terra', display_name: 'GPT-5.6-Terra', visibility: 'list' },
    ] }) },
    appServerFactory: () => ({
      start: async () => {},
      request: async () => {
        requests++
        const models = [{ model: 'gpt-5.6-terra', hidden: false }]
        if (requests > 1) models.unshift({ model: 'gpt-6-astra', hidden: false })
        return { data: models }
      },
      end: () => {},
    }),
    settleMs: 0,
  })
  assert.equal(requests, 3)
  assert.equal(result.attempts, 3)
  assert.deepEqual(result.models.map((model) => model.value), ['gpt-6-astra', 'gpt-5.6-terra'])
})

test('Codex catalog preserves a live response if a later settling request fails', async () => {
  let requests = 0
  const result = await loadCodexModelCatalog({
    cwd: '/repo',
    env: {},
    home: '/fake',
    fsImpl: { readFileSync: () => JSON.stringify({ models: [
      { slug: 'gpt-5.6-terra', display_name: 'GPT-5.6-Terra', visibility: 'list' },
    ] }) },
    appServerFactory: () => ({
      start: async () => {},
      request: async () => {
        requests++
        if (requests > 1) throw new Error('refresh unavailable')
        return { data: [{ model: 'gpt-6-astra', hidden: false }] }
      },
      end: () => {},
    }),
    settleMs: 0,
  })
  assert.equal(result.source, 'model/list')
  assert.equal(requests, 3)
  assert.equal(result.models[0]?.value, 'gpt-6-astra')
  assert.match(result.reason, /refresh unavailable/)
})

test('Codex catalog falls back to disk only when the live authority is unavailable', async () => {
  const result = await loadCodexModelCatalog({
    cwd: '/repo',
    env: {},
    home: '/fake',
    fsImpl: { readFileSync: () => JSON.stringify({ models: [
      { slug: 'gpt-5.6-terra', display_name: 'GPT-5.6-Terra', visibility: 'list' },
    ] }) },
    appServerFactory: () => ({
      start: async () => { throw new Error('native catalog unavailable') },
      end: () => {},
    }),
  })
  assert.equal(result.source, 'disk-cache')
  assert.equal(result.models[0]?.value, 'gpt-5.6-terra')
  assert.match(result.reason, /native catalog unavailable/)
})

test('Codex thread usage reads the final native token_count record', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-codex-usage-'))
  const dir = path.join(home, 'sessions', '2026', '07', '13')
  fs.mkdirSync(dir, { recursive: true })
  const sessionId = '019f57f3-7372-7741-a466-ab4a9460830b'
  fs.writeFileSync(path.join(dir, `rollout-test-${sessionId}.jsonl`), [
    JSON.stringify({ payload: { type: 'token_count', info: { last_token_usage: { total_tokens: 50 }, total_token_usage: { input_tokens: 100, cached_input_tokens: 80, output_tokens: 5 }, model_context_window: 1000 } } }),
    JSON.stringify({ payload: { type: 'token_count', info: { last_token_usage: { total_tokens: 63782 }, total_token_usage: { input_tokens: 95_944_733, cached_input_tokens: 93_587_456, output_tokens: 127_484 }, model_context_window: 353400 }, rate_limits: { plan_type: 'pro' } } }),
  ].join('\n') + '\n')
  assert.deepEqual(readCodexThreadUsage(sessionId, { home }), {
    context: { used: 63782, max: 353400 },
    total: { input_tokens: 95_944_733, cached_input_tokens: 93_587_456, output_tokens: 127_484 },
    rateLimits: { plan_type: 'pro' },
  })
  fs.rmSync(home, { recursive: true, force: true })
})

test('App Server token usage preserves native rate-limit metadata', () => {
  assert.deepEqual(codexUsageSnapshotFromAppServer({
    last: { totalTokens: 63_782 },
    total: { inputTokens: 95_944_733, cachedInputTokens: 93_587_456, outputTokens: 127_484 },
    modelContextWindow: 353_400,
    rateLimits: { planType: 'pro', primary: { usedPercent: 12 } },
  }), {
    context: { used: 63_782, max: 353_400 },
    total: { input_tokens: 95_944_733, cached_input_tokens: 93_587_456, output_tokens: 127_484 },
    rateLimits: { planType: 'pro', primary: { usedPercent: 12 } },
  })
})

test('a zero-byte Codex rollout is not resumable, while missing and non-empty rollouts remain eligible', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-codex-resume-'))
  const dir = path.join(home, 'sessions', '2026', '07', '14')
  fs.mkdirSync(dir, { recursive: true })
  const emptyId = '019f61a9-f03d-7d90-be2d-65bec6ee5c7c'
  const validId = '019f61aa-1111-7222-8333-444455556666'
  fs.writeFileSync(path.join(dir, `rollout-test-${emptyId}.jsonl`), '')
  fs.writeFileSync(path.join(dir, `rollout-test-${validId}.jsonl`), '{"type":"session_meta"}\n')

  assert.equal(codexThreadCanResume(emptyId, { home }), false)
  assert.equal(codexThreadCanResume(validId, { home }), true)
  assert.equal(codexThreadCanResume('thread-stored-elsewhere', { home }), true)
  assert.equal(codexThreadCanResume(null, { home }), false)
  fs.rmSync(home, { recursive: true, force: true })
})

test('Codex receives the lane role and fresh room context before the human turn', () => {
  assert.equal(buildCodexPrompt({
    text: 'Fix the failing test.',
    terminalRolePrompt: 'You are a spawned sub-terminal.',
    rolePrompt: 'You own the API slice.',
    roomContext: () => 'ROOM NOW: terminal 1234 is reviewing.',
  }), `<thinkpool-context>\nYou are a spawned sub-terminal.\n\n${THINKPOOL_RUNTIME_TURN_REMINDER}\n\nYou own the API slice.\n\nROOM NOW: terminal 1234 is reviewing.\n</thinkpool-context>\n\nFix the failing test.`)
  assert.equal(buildCodexPrompt({ text: 'hello' }), `<thinkpool-context>\n${THINKPOOL_RUNTIME_TURN_REMINDER}\n\n${CODEX_ROOM_CASCADE_REMINDER}\n</thinkpool-context>\n\nhello`)
  assert.match(CODEX_ROOM_CASCADE_REMINDER, /spawn_terminal/)
  assert.match(CODEX_ROOM_CASCADE_REMINDER, /obey the authoritative TERMINAL ROLE/)
  assert.match(CODEX_ROOM_CASCADE_REMINDER, /Internal Codex collaboration workers and hidden in-process subagents are not thinkpool terminals/)
  const ultra = buildCodexPrompt({ text: 'Build it.' })
  assert.doesNotMatch(ultra, /CODEX ULTRA IN thinkpool/)
  assert.doesNotMatch(ultra, /Ultra means maximum Codex reasoning plus proactive thinkpool Cascade/)
  assert.ok(THINKPOOL_RUNTIME_TURN_REMINDER.includes(THINKPOOL_CASCADE_RULE))
  assert.match(THINKPOOL_RUNTIME_TURN_REMINDER, /sliceType=scaffold/)
  assert.match(THINKPOOL_RUNTIME_TURN_REMINDER, /never declare the Cascade done or yield a final result while owned workers remain uncollected/)
})

test('fresh Codex threads receive the thinkpool remote-delivery preamble once', () => {
  const first = buildCodexPrompt({ text: 'Build the mockup.', firstTurn: true })
  assert.ok(first.startsWith(`<thinkpool-context>\n${CODEX_THINKPOOL_FIRST_TURN_PREAMBLE}`))
  assert.match(first, /unless a person explicitly says they are at the host machine, assume everyone .* is remote/i)
  assert.match(first, /GitHub Pages/)
  assert.match(first, /capture and surface desktop\/mobile PNG evidence inline/i)
  assert.match(first, /shareable browser URL/i)
  assert.ok(first.includes(THINKPOOL_DESIGN_DELIVERY_RULE))
  assert.match(first, /thinkpool Design card with both desktop \(1440×900\) and mobile \(390×844\) previews/)
  assert.match(first, /Never paste raw HTML into chat, send an \.html file as the room deliverable/)
  assert.match(first, /bare URL or single screenshot/)
  assert.match(first, /capture the actual route at both viewports/)
  assert.match(first, /never hand-recreate it from memory/)
  assert.match(first, /preserve explicit model and effort choices/)
  assert.match(first, /never silently replace a requested Astra model with Terra/)
  assert.match(first, /gpt-5\.6-luna/)
  assert.match(first, /gpt-5\.6-terra/)
  assert.match(first, /CASCADE WORKFLOW \(when requested or permitted by the current runtime policy/)
  assert.match(first, /external terminal multiplexer, orchestrator, agent manager, IDE task runner/)
  assert.match(first, /persistent room-level Design workspace/)
  assert.match(first, /Design · Page name beneath the producing terminal in its Ensemble row/)
  assert.match(first, /creates no terminal, agent runtime, or worker slot/)
  assert.ok(first.endsWith('\n\nBuild the mockup.'))

  const later = buildCodexPrompt({ text: 'Now revise it.', firstTurn: false, promptIndex: 1 })
  assert.equal(later, `<thinkpool-context>\n${THINKPOOL_RUNTIME_SALIENCE_REMINDER}\n</thinkpool-context>\n\nNow revise it.`)
  assert.ok(!later.includes(CODEX_THINKPOOL_FIRST_TURN_PREAMBLE))
  assert.doesNotMatch(later, /without waiting for the people to know a tool name, magic word, or workflow/)

  const visual = buildCodexPrompt({ text: 'Now revise the mobile UI.', firstTurn: false, promptIndex: 2 })
  assert.match(visual, /visual-proof:/)
  assert.match(visual, /DESIGN ROUTE:/)
  assert.match(visual, /Do not duplicate the card renders as inline PNGs/)

  const laterStillCompact = buildCodexPrompt({ text: 'Continue.', firstTurn: false, promptIndex: 5 })
  assert.equal(laterStillCompact, `<thinkpool-context>\n${THINKPOOL_RUNTIME_SALIENCE_REMINDER}\n</thinkpool-context>\n\nContinue.`)
  const recovery = buildCodexPrompt({ text: 'Continue.', firstTurn: false, promptIndex: 5, forceFullReminder: true })
  assert.match(recovery, /without waiting for the people to know a tool name, magic word, or workflow/)
  assert.match(recovery, /Honor explicit steering such as single-lane, do not contact another room/)
  assert.match(recovery, /do not also surface duplicate inline PNGs/)
  assert.match(recovery, /spawn_terminal/)
})

test('Codex uses the compact trusted continuation contract for worker completions', () => {
  const text = '[thinkpool worker completion signal]\nOne lane finished.'
  const internal = buildCodexPrompt({
    text,
    terminalRolePrompt: 'FULL TERMINAL ROLE',
    rolePrompt: 'FULL ROLE CONTRACT',
    roomContext: 'ROOM NOW',
    promptIndex: 7,
    forceFullReminder: true,
    turnCause: 'worker_completion',
  })
  assert.equal(internal, `<thinkpool-context>\n${THINKPOOL_WORKER_COMPLETION_REMINDER}\n\nROOM NOW\n</thinkpool-context>\n\n${text}`)
  assert.doesNotMatch(internal, /FULL TERMINAL ROLE|FULL ROLE CONTRACT|work-routing:/)

  const pasted = buildCodexPrompt({ text, promptIndex: 7 })
  assert.match(pasted, /work-routing:/)
})

test('main conductors and Ensemble workers use separate creation tools and model tiers', () => {
  const src = fs.readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
  const mainStart = src.indexOf("'open_main_terminal'")
  const workerStart = src.indexOf("'spawn_terminal'", mainStart + 1)
  assert.ok(mainStart >= 0 && workerStart > mainStart)
  const mainRegistration = src.slice(mainStart, mainStart + 3000)
  const workerRegistration = src.slice(workerStart, workerStart + 3000)
  assert.match(mainRegistration, /independent MAIN terminal/)
  assert.match(mainRegistration, /no spawnedBy owner/)
  assert.match(mainRegistration, /even for ordinary work or a handoff/)
  assert.match(mainRegistration, /main-terminal routing wins/)
  assert.match(workerRegistration, /WORKER SUB-TERMINAL/)
  assert.match(workerRegistration, /worker-only/)
  assert.match(workerRegistration, /never select Sol for routine workers/)
  assert.doesNotMatch(workerRegistration, /cascadeRole: z\.enum/)
})

test('bridge restart sends empty Codex rollouts through fresh-thread recap recovery', () => {
  const src = fs.readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
  const start = src.indexOf('const resumable = shouldAttemptNativeResume(rec')
  assert.ok(start >= 0)
  // Window sized to the restore block; it grew past 7500 chars when the restore
  // call learned repoRoot (2026-09-30), and again for willContinue (2026-12-30). The
  // order assertions below are the contract.
  const restore = src.slice(start, start + 9500)
  assert.match(restore, /shouldAttemptNativeResume\(rec, \{ canResume, codexThreadCanResume \}\)/)
  assert.match(restore, /resume: resumable \? rec\.sessionId : undefined/)
  assert.match(restore, /re && willContinue/)
  assert.match(restore, /re\.pendingInterruptedRecovery = \{ resumable, recap: recoveryRecap \}/)
  const queued = restore.indexOf('re.pendingInterruptedRecovery')
  const ready = restore.indexOf("process.send({ t: 'room-ready'")
  const dispatched = restore.indexOf('recoverInterruptedTurn(entry, pending)')
  assert.ok(queued >= 0 && ready > queued && dispatched > ready,
    'interrupted recovery is queued during restore and starts only after room-ready')
})
