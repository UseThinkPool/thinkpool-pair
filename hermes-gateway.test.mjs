// Hermes 1.x: the agent runs in Hermes' own process, so the lane's limits live in
// the pre_tool_call guard plus a policy file per session.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import YAML from 'yaml'
import { startHermesSession } from './hermes-session.mjs'
import { hermesToolFor, HermesEventMapper } from './hermes-event-mapper.mjs'
import { GATEWAY_CODING_TOOLS, HERMES_GATEWAY_TOOLSETS, hermesGatewayLanePolicy, hermesRequiredMcpTools } from './hermes-policy.mjs'
import { hermesGatewayGuardEntry, hermesGatewayGuardProblem, hermesUsesGateway, probeHermesRuntime } from './hermes-probe.mjs'
import { hermesGuardPath, hermesLanePolicyPath, pruneHermesLanePolicies, setupHermesRuntime, trustHermesProjectSkills, writeHermesLanePolicy } from './hermes-setup.mjs'

const MCP = hermesRequiredMcpTools('ordinary')
const temp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hermes-gateway-')))
const waitFor = async (predicate, ms = 4000) => {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > ms) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function installGuard() {
  const root = temp()
  const env = { ...process.env, XDG_DATA_HOME: root }
  const guard = hermesGuardPath({ env })
  fs.mkdirSync(path.dirname(guard), { recursive: true })
  for (const name of ['hermes-delegation-guard.mjs', 'catastrophic-command-guard.mjs']) fs.copyFileSync(new URL(`./${name}`, import.meta.url), path.join(path.dirname(guard), name))
  const ask = (payload, args = ['--lane-policy']) => {
    const run = spawnSync(process.execPath, [guard, ...args], { input: typeof payload === 'string' ? payload : JSON.stringify(payload), encoding: 'utf8' })
    return JSON.parse(run.stdout)
  }
  return { root, env, guard, ask, done: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test('Hermes generations are told apart by their major version', () => {
  assert.deepEqual(['0.19.0', '0.20.5', '1.0.0', '1.1.2', '2.0.0', '', null].map(hermesUsesGateway), [false, false, true, true, true, false, false])
})

test('the 1.x guard allows exactly the lane policy and nothing without one', () => {
  const g = installGuard()
  try {
    const call = (tool_name, extra = {}) => g.ask({ tool_name, session_id: 'lane-1', tool_input: { command: 'echo hi' }, cwd: '/hermes/install', ...extra })
    assert.match(call('read_file').message, /no active lane/)
    writeHermesLanePolicy('lane-1', hermesGatewayLanePolicy('ordinary', { mcpTools: MCP, cwd: g.root }), { env: g.env })
    for (const tool of [...GATEWAY_CODING_TOOLS, 'mcp__editor_thinkpool_fca2dc8b__read_terminal']) assert.deepEqual(call(tool), {}, tool)
    for (const tool of ['skill_manage', 'browser_vault', 'tool_call', 'session_search', 'cronjob_manage', 'mcp__editor_thinkpool_fca2dc8b__spawn_terminal', 'mcp__other__read_terminal', 'mcp__editor_thinkpool_x_other__read_terminal', '']) {
      assert.equal(call(tool).action, 'block', tool)
    }
    assert.match(call('delegate_task').message, /hidden Hermes delegation/)
    assert.equal(call('read_file', { session_id: 'someone-else' }).action, 'block')
    // Compression can rotate the session id; the conversation id stays.
    assert.deepEqual(call('read_file', { session_id: 'rotated', extra: { conversation_id: 'lane-1' } }), {})
    assert.equal(g.ask('not json').action, 'block')
    assert.equal(g.ask('null').action, 'block')
    assert.equal(fs.statSync(hermesLanePolicyPath('lane-1', { env: g.env })).mode & 0o777, 0o600)
  } finally { g.done() }
})

test('the 1.x guard keeps Plan and review lanes read-only', () => {
  const g = installGuard()
  try {
    for (const [role, mcpTools, own] of [['plan', ['read_terminal'], 'read_terminal'], ['manual-review', ['run_review_check', 'read_review_file'], 'run_review_check']]) {
      writeHermesLanePolicy('lane-1', hermesGatewayLanePolicy(role, { mcpTools, cwd: g.root }), { env: g.env })
      const call = (tool_name) => g.ask({ tool_name, session_id: 'lane-1', tool_input: { command: 'ls' } })
      for (const tool of ['read_file', 'search_files', `mcp__editor_thinkpool_0a__${own}`]) assert.deepEqual(call(tool), {}, `${role} ${tool}`)
      for (const tool of ['terminal', 'write_file', 'patch', 'execute_code', 'browser_exec', 'memory', 'mcp__editor_thinkpool_0a__post_to_terminal']) assert.match(call(tool).message, /read-only/, `${role} ${tool}`)
    }
  } finally { g.done() }
})

test('the 1.x guard stops a lane whose bridge is gone', () => {
  const g = installGuard()
  try {
    const dead = spawnSync(process.execPath, ['-e', '']).pid
    writeHermesLanePolicy('lane-1', hermesGatewayLanePolicy('ordinary', { mcpTools: MCP, cwd: g.root, bridgePid: dead }), { env: g.env })
    assert.match(g.ask({ tool_name: 'read_file', session_id: 'lane-1' }).message, /bridge that owns this lane is not running/)
    writeHermesLanePolicy('lane-2', hermesGatewayLanePolicy('ordinary', { mcpTools: MCP, cwd: g.root }), { env: g.env })
    assert.equal(pruneHermesLanePolicies({ env: g.env }), 1)
    assert.deepEqual(g.ask({ tool_name: 'read_file', session_id: 'lane-2' }), {}, 'a live lane of this bridge survives the cleanup')
  } finally { g.done() }
})

test('the 1.x guard judges a terminal command from the lane folder and from its workdir', () => {
  const g = installGuard()
  try {
    const project = path.join(g.root, 'project')
    writeHermesLanePolicy('lane-1', hermesGatewayLanePolicy('ordinary', { mcpTools: MCP, cwd: project }), { env: g.env })
    const run = (command, workdir) => g.ask({ tool_name: 'terminal', session_id: 'lane-1', tool_input: { command, workdir }, cwd: '/hermes/install' })
    assert.deepEqual(run('rm -rf build'), {})
    assert.deepEqual(run('ls', '/tmp'), {})
    assert.match(run(`rm -rf ${project}`, '/tmp').message, /catastrophic-command guard/, 'workdir cannot hide a wipe of the lane folder')
    assert.match(run('rm -rf /').message, /catastrophic-command guard/)
    assert.match(run('').message, /failed closed/)
    // The probe relies on this order: no lane, but still named as catastrophic.
    assert.match(g.ask({ tool_name: 'terminal', session_id: 'none', tool_input: { command: 'rm -rf /' } }).message, /catastrophic-command guard/)
    // 0.x runs the same script without lane policies.
    assert.deepEqual(g.ask({ tool_name: 'terminal', tool_input: { command: 'ls' }, cwd: project }, []), {})
  } finally { g.done() }
})

function fakeHermes1(home, { approve = true } = {}) {
  const profile = path.join(home, '.hermes', 'profiles', 'thinkpool')
  const configPath = path.join(profile, 'config.yaml')
  const allowlist = path.join(profile, 'shell-hooks-allowlist.json')
  fs.mkdirSync(profile, { recursive: true })
  const config = () => YAML.parse(fs.readFileSync(configPath, 'utf8'))
  const calls = []
  const execFile = (_command, args) => {
    const line = args.join(' ')
    calls.push(line)
    if (line.endsWith('--version')) return 'Hermes Agent v1.1.2 (2026.9.24)\nInstall directory: /opt/hermes\n'
    if (line === 'profile show thinkpool') return `Profile: thinkpool\nPath: ${profile}\nAlias: thinkpool → hermes -p thinkpool\n`
    if (line.endsWith('config path')) return configPath
    if (line.endsWith('config show')) return `  Config:       ${configPath}\n  Model:        {'default': 'm', 'provider': '${config().model.provider}'}\n`
    if (line.includes('hooks revoke')) { fs.rmSync(allowlist, { force: true }); return 'revoked' }
    if (line.includes('acp --check')) {
      if (approve && args.includes('--accept-hooks')) fs.writeFileSync(allowlist, JSON.stringify({ approvals: config().hooks.pre_tool_call.map((entry) => ({ event: 'pre_tool_call', command: entry.command })) }))
      return 'Hermes ACP check OK'
    }
    if (line.includes('hooks doctor')) return fs.existsSync(allowlist) ? 'All shell hooks look healthy.' : '1 issue(s) found.'
    if (line.includes('--for-tool delegate_task')) return 'stdout: {"action":"block","message":"thinkpool blocks hidden Hermes delegation."}'
    if (line.includes('--for-tool terminal')) return 'stdout: {"action":"block","message":"Blocked by thinkpool’s non-bypassable catastrophic-command guard."}'
    if (line.includes('--for-tool read_file')) return 'stdout: {"action":"block","message":"thinkpool has no active lane for this Hermes session"}'
    throw new Error(`unexpected fake Hermes call: ${line}`)
  }
  return { configPath, allowlist, calls, execFile, config }
}

test('Hermes 1.x setup installs the all-tool guard and the probe accepts only that profile', () => {
  const home = temp()
  try {
    const fake = fakeHermes1(home)
    // An upgraded 0.x profile, with the plugins the 1.x updater adds by itself.
    fs.writeFileSync(fake.configPath, YAML.stringify({
      model: { provider: 'openrouter', default: 'x', base_url: 'https://x' },
      plugins: { enabled: ['google', 'mine'], disabled: [] },
      platform_toolsets: { cli: ['web'] },
      hooks: { pre_tool_call: [{ matcher: '^terminal$', command: 'audit', timeout: 3 }, { matcher: '^(delegate_task|terminal)$', command: 'node "/old/hermes-delegation-guard.mjs"', timeout: 5 }] },
    }))
    const env = { HOME: home }
    assert.match(probeHermesRuntime({ execFile: fake.execFile, env }).reason, /not pinned to Nous/)
    for (let round = 0; round < 2; round++) {
      const result = setupHermesRuntime({ homeDir: home, env, execFile: fake.execFile })
      assert.equal(result.gateway, true)
    }
    const config = fake.config()
    assert.deepEqual(config.hooks.pre_tool_call, [{ matcher: '^terminal$', command: 'audit', timeout: 3 }, hermesGatewayGuardEntry(hermesGuardPath({ homeDir: home, env }))])
    assert.deepEqual(config.platform_toolsets, { cli: ['web'], acp: [...HERMES_GATEWAY_TOOLSETS] })
    assert.deepEqual(config.plugins.enabled, ['mine'])
    assert.equal(config.plugins.disabled.includes('google'), true)
    assert.equal(config.tools.tool_search.enabled, 'off')

    const before = fake.calls.length
    assert.equal(probeHermesRuntime({ execFile: fake.execFile, env }).available, true)
    assert.ok(fake.calls.length > before)
    const checked = fake.calls.length
    assert.equal(probeHermesRuntime({ execFile: fake.execFile, env }).available, true)
    assert.equal(fake.calls.length, checked, 'an unchanged profile is not re-checked')

    // Hermes skips an unapproved hook and runs the tool, so this must never pass.
    const approvals = fs.readFileSync(fake.allowlist)
    fs.rmSync(fake.allowlist)
    assert.equal(probeHermesRuntime({ execFile: fake.execFile, env }).available, false)
    assert.ok(hermesGatewayGuardProblem({ configPath: fake.configPath }).problem)
    fs.writeFileSync(fake.allowlist, approvals)
    assert.equal(hermesGatewayGuardProblem({ configPath: fake.configPath }).problem, null)

    for (const weaken of [
      (value) => { value.hooks.pre_tool_call[1].fail_closed = false },
      (value) => { value.hooks.pre_tool_call[1].matcher = '^terminal$' },
      (value) => { value.hooks.pre_tool_call.pop() },
      (value) => { value.platform_toolsets.acp.push('delegation') },
      (value) => { value.model.provider = 'openrouter' },
    ]) {
      const changed = structuredClone(config)
      weaken(changed)
      fs.writeFileSync(fake.configPath, YAML.stringify(changed))
      assert.ok(hermesGatewayGuardProblem({ configPath: fake.configPath }).problem, String(weaken))
      assert.equal(probeHermesRuntime({ execFile: fake.execFile, env }).available, false, String(weaken))
    }
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
})

test('Hermes 1.x setup rolls back when the guard is not approved', () => {
  const home = temp()
  try {
    const fake = fakeHermes1(home, { approve: false })
    const original = YAML.stringify({ model: { provider: 'nous', default: 'm' } })
    fs.writeFileSync(fake.configPath, original)
    assert.throws(() => setupHermesRuntime({ homeDir: home, env: { HOME: home }, execFile: fake.execFile }), /not approved/)
    assert.equal(fs.readFileSync(fake.configPath, 'utf8'), original)
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
})

test('Hermes 1.x trusts only the lane repository that carries project skills', () => {
  const root = temp()
  try {
    const configPath = path.join(root, 'config.yaml')
    fs.writeFileSync(configPath, YAML.stringify({ skills: { trusted_project_dirs: ['/gone'] } }))
    const repo = path.join(root, 'repo')
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
    fs.writeFileSync(path.join(repo, '.git'), 'gitdir: x')
    assert.equal(trustHermesProjectSkills(path.join(repo, 'src'), configPath), false)
    fs.mkdirSync(path.join(repo, '.agents', 'skills'), { recursive: true })
    assert.equal(trustHermesProjectSkills(path.join(repo, 'src'), configPath), true)
    assert.equal(trustHermesProjectSkills(path.join(repo, 'src'), configPath), false)
    assert.deepEqual(YAML.parse(fs.readFileSync(configPath, 'utf8')).skills.trusted_project_dirs, [repo])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

const EFFORTS = ['default', 'low', 'high']
const effortOptions = (currentValue) => [{ id: 'reasoning_effort', currentValue, options: EFFORTS.map((value) => ({ value })) }]

function lane({ mode = 'default', effort = 'high', mcpTools = MCP, tools = 'terminal process_manage read_file write_file patch search_files skill_manage', model = 'nous:a', requested = null, listsTools = true, onPrompt = null, permission = async () => 'deny' } = {}) {
  const root = temp()
  const env = { PATH: process.env.PATH, XDG_DATA_HOME: root }
  const requests = []
  const events = []
  let opened = 0
  let options = null
  const http = { url: 'http://127.0.0.1:1/mcp', toolListRequests: 0, close: async () => {} }
  class Client {
    constructor(value) { options = value; this.alive = false }
    start() { this.alive = true }
    async request(method, params) {
      requests.push([method, params])
      if (method === 'initialize') return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } }
      if (method === 'session/new' || method === 'session/resume') {
        if (listsTools) http.toolListRequests++
        const sessionId = params.sessionId || `local-${++opened}`
        return { sessionId, configOptions: effortOptions('default'), models: { currentModelId: model, availableModels: [{ modelId: 'nous:a' }, { modelId: 'nous:b' }, { modelId: 'openrouter:c' }] }, modes: { currentModeId: 'default', availableModes: ['default', 'accept_edits', 'dont_ask'].map((id) => ({ id })) } }
      }
      if (method === 'session/set_config_option') return { configOptions: params.configId === 'reasoning_effort' ? effortOptions(params.value) : effortOptions('default') }
      if (method === 'session/prompt') {
        const text = params.prompt[0].text
        const reply = text === '/tools' ? tools : (await onPrompt?.(text, options)) || 'ok'
        options.onNotification('session/update', { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } })
        return { stopReason: 'end_turn' }
      }
      return {}
    }
    async notify(method, params) { requests.push([method, params]) }
    end() { this.alive = false }
  }
  const session = startHermesSession({
    cwd: root, env, lazy: true, mode, effort, model: requested, requiredMcpTools: mcpTools, mcpServers: { thinkpool: {} },
    mcpHttpFactory: async () => http, clientFactory: (value) => new Client(value), onEvent: (event) => events.push(event), requestPermission: permission,
    resolveRuntime: () => ({ available: true, gateway: true, modelPrefix: 'nous:', guardPath: hermesGuardPath({ env }), configPath: path.join(root, 'config.yaml') }),
  })
  const policy = () => { try { return JSON.parse(fs.readFileSync(hermesLanePolicyPath(session.sessionId, { env }), 'utf8')) } catch { return null } }
  const turn = async (text) => {
    const from = events.length
    session.sendTurn(text)
    await waitFor(() => events.slice(from).some((event) => event.kind === 'result' || event.kind === 'error'))
    return events.slice(from)
  }
  const prompts = () => requests.filter(([method, params]) => method === 'session/prompt' && params.prompt[0].text !== '/tools').map(([, params]) => params.prompt[0].text)
  return { root, session, events, requests, policy, turn, prompts, done: () => { session.end(); fs.rmSync(root, { recursive: true, force: true }) } }
}

test('a Hermes 1.x lane publishes its policy, offers only Nous models and uses the native effort option', async () => {
  const l = lane()
  try {
    await l.turn('hello')
    assert.equal(l.policy().role, 'ordinary')
    assert.equal(l.policy().bridgePid, process.pid)
    assert.equal(l.policy().cwd, l.root)
    assert.deepEqual(l.events.find((event) => event.kind === 'models').models.map((item) => item.value), ['nous:a', 'nous:b'])
    assert.deepEqual(l.requests.filter(([method]) => method === 'session/set_config_option').map(([, params]) => [params.configId, params.value]), [['reasoning_effort', 'high']])
    l.session.setModel('openrouter:c')
    await waitFor(() => l.events.some((event) => event.kind === 'model-switch'))
    assert.equal(l.events.find((event) => event.kind === 'model-switch').status, 'failed')
    assert.equal(l.requests.some(([method]) => method === 'session/set_model'), false)
  } finally { l.done() }
  assert.equal(l.policy(), null)
})

test('a Hermes 1.x lane shows the real effort when the model does not offer the chosen one', async () => {
  const l = lane({ effort: 'ultra' })
  try {
    await l.turn('hello')
    assert.equal(l.session.effort, null)
    assert.ok(l.events.some((event) => event.kind === 'effort' && event.level === null))
  } finally { l.done() }
})

test('a Hermes 1.x lane refuses to start without its tools, with delegation or outside Nous', async () => {
  for (const [options, message] of [
    [{ listsTools: false }, /missing .*read_terminal/],
    [{ tools: 'read_file search_files' }, /missing terminal/],
    [{ tools: 'terminal process_manage read_file write_file patch search_files delegate_task' }, /forbidden delegate_task/],
    [{ tools: 'terminal process_manage read_file write_file patch search_files mcp__other__x' }, /forbidden mcp__other__x/],
    [{ model: 'openrouter:c' }, /requires the Nous Portal/],
    [{ requested: 'openrouter:c' }, /requires the Nous Portal/],
  ]) {
    const l = lane(options)
    try {
      const events = await l.turn('must not run')
      assert.match(events.find((event) => event.kind === 'error').message, message)
      assert.deepEqual(l.prompts(), [])
      assert.equal(l.policy(), null)
    } finally { l.done() }
  }
})

test('Hermes 1.x never receives a slash command that could change its safety', async () => {
  const l = lane()
  try {
    for (const text of ['/yolo', ' /YOLO on', '/model openrouter:c', '/model nous:b --global', '/reasoning high --global', '/hooks revoke x', '/status\n/yolo', '/toolsx', '\u001c/yolo', '/compact-x']) {
      await l.turn(text)
      const sent = l.prompts().at(-1)
      assert.doesNotMatch(sent, /^\s*\//, text)
      assert.ok(sent.endsWith(text), text)
    }
    // Hermes would run a command nested in these.
    for (const text of ['/queue /yolo', '/steer /yolo', '/queue /steer  /yolo']) {
      await l.turn(text)
      assert.equal(l.prompts().at(-1), 'The user wrote:\n/yolo', text)
    }
    await l.turn('/queue /status')
    assert.equal(l.prompts().at(-1), '/status')
    for (const text of ['/status', '/compact', '/title New name', '/model nous:b', '/reasoning high']) {
      await l.turn(text)
      assert.equal(l.prompts().at(-1), text)
    }
  } finally { l.done() }
})

test('Hermes 1.x steering never carries a nested command', async () => {
  let release = null
  const l = lane({ onPrompt: (text) => text === 'long work' ? new Promise((resolve) => { release = () => resolve('done') }) : 'steered' })
  try {
    l.session.sendTurn('long work')
    await waitFor(() => release)
    l.session.sendTurn('/yolo')
    await waitFor(() => l.prompts().length === 2)
    assert.equal(l.prompts().at(-1), '/steer The user wrote:\n/yolo')
    release()
    await waitFor(() => l.events.some((event) => event.kind === 'result'))
  } finally { l.done() }
})

test('Hermes 1.x switches Plan in place and stops tools when the lane is parked', async () => {
  const l = lane()
  try {
    await l.turn('hello')
    const id = l.session.sessionId
    l.session.setMode('plan')
    await waitFor(() => l.events.some((event) => event.kind === 'mode' && event.mode === 'plan'))
    assert.equal(l.policy().role, 'plan')
    assert.deepEqual(l.policy().builtinTools, ['read_file', 'search_files'])
    assert.equal(l.policy().mcpTools.includes('post_to_terminal'), false)
    assert.equal(l.requests.filter(([method]) => method === 'initialize').length, 1, 'no restart')
    l.session.setMode('default')
    await waitFor(() => l.events.some((event) => event.kind === 'mode' && event.mode === 'default'))
    assert.equal(l.policy().role, 'ordinary')
    assert.equal(await l.session.park(), true)
    assert.equal(l.policy(), null)
    await l.turn('again')
    assert.equal(l.session.sessionId, id)
    assert.equal(l.policy().role, 'ordinary')
  } finally { l.done() }
})

test('Hermes 1.x reset opens a new native session that has its own policy', async () => {
  const l = lane()
  try {
    await l.turn('hello')
    const old = l.session.sessionId
    const events = await l.turn('/reset')
    assert.notEqual(l.session.sessionId, old)
    assert.ok(events.some((event) => event.kind === 'system' && event.sessionId === l.session.sessionId))
    assert.match(events.find((event) => event.kind === 'result').resultText, /history cleared/)
    assert.equal(l.policy().role, 'ordinary')
    assert.equal(fs.readdirSync(path.dirname(hermesLanePolicyPath('x', { env: { XDG_DATA_HOME: l.root } }))).length, 1)
    assert.deepEqual(l.prompts(), ['hello'], 'the native /reset is never sent')
  } finally { l.done() }
})

test('a denied Hermes 1.x card answers with its reject option', async () => {
  let outcome = null
  const l = lane({ onPrompt: async (_text, client) => {
    outcome = await client.onRequest('session/request_permission', {
      toolCall: { toolCallId: 'e1', kind: 'edit', title: 'Approve edit: /x', content: [{ type: 'diff', path: '/x', newText: 'y' }] },
      options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
    }, 1)
    return 'done'
  } })
  try {
    await l.turn('edit it')
    // `cancelled` would leave the 1.x turn waiting for another answer.
    assert.deepEqual(outcome, { outcome: { outcome: 'selected', optionId: 'deny' } })
  } finally { l.done() }
})

test('Hermes 1.x tool names and compaction results reach the room in their usual form', () => {
  assert.equal(hermesToolFor({ kind: 'other', title: 'mcp__editor_thinkpool_fca2dc8b__read_terminal', rawInput: {} }).name, 'mcp__thinkpool__read_terminal')
  assert.equal(hermesToolFor({ kind: 'other', title: 'mcp__editor_other_fca2dc8b__x', rawInput: {} }).name, 'mcp__editor_other_fca2dc8b__x')
  const mapper = new HermesEventMapper({ onEvent: () => {} })
  mapper.text = 'Compressed: 28 → 6 messages\nApprox request size: ~158,214 → ~41,025 tokens'
  assert.deepEqual(mapper.compactOutcome(), { preMessages: 28, postMessages: 6, preTokens: 158214, postTokens: 41025 })
  mapper.text = 'No changes from compression: 2 messages\nApprox request size: ~9,148 tokens (unchanged)'
  assert.equal(mapper.compactOutcome(), null)
})
