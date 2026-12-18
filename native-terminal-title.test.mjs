import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  claudeProjectDirName,
  codexTitlePrompt,
  generateCodexTitle,
  pickCodexTitleModel,
  readClaudeAiTitle,
  watchClaudeAiTitle,
} from './native-terminal-title.mjs'
import { cleanNativeTerminalName } from './terminal-name.mjs'
import { HermesEventMapper } from './hermes-event-mapper.mjs'

const SESSION = '26c28362-1d4d-40b1-afff-038257168608'

function claudeFixture(lines, { cwd = '/Users/max/Projects/app', dirName = claudeProjectDirName(cwd) } = {}) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-claude-title-'))
  const dir = path.join(configDir, 'projects', dirName)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `${SESSION}.jsonl`), lines.map((line) => typeof line === 'string' ? line : JSON.stringify(line)).join('\n'))
  return { configDir, cwd }
}

test('Claude ai-title is read from the session transcript, latest wins, never the prompt', () => {
  const { configDir, cwd } = claudeFixture([
    { type: 'user', message: { content: 'please fix the login redirect loop' } },
    { type: 'ai-title', aiTitle: 'Login redirect loop', sessionId: SESSION },
    { type: 'custom-title', customTitle: 'User rename', sessionId: SESSION },
    { type: 'ai-title', aiTitle: 'Fix login redirect loop', sessionId: SESSION },
    '{"type":"ai-title","aiTi',
  ])
  assert.equal(readClaudeAiTitle({ sessionId: SESSION, configDir, cwd }), 'Fix login redirect loop')
  // cwd mismatch falls back to scanning project directories.
  assert.equal(readClaudeAiTitle({ sessionId: SESSION, configDir, cwd: '/elsewhere' }), 'Fix login redirect loop')
})

test('Claude transcript without an ai-title yields no name', () => {
  const { configDir, cwd } = claudeFixture([{ type: 'user', message: { content: 'Fix email links' } }])
  assert.equal(readClaudeAiTitle({ sessionId: SESSION, configDir, cwd }), null)
  assert.equal(readClaudeAiTitle({ sessionId: 'not-a-uuid', configDir, cwd }), null)
  assert.equal(readClaudeAiTitle({ sessionId: SESSION, configDir: '/nonexistent/config', cwd }), null)
})

test('Claude title watch polls until the session exists and delivers one title', () => {
  const timers = []
  const reads = []
  let sessionId = null
  let title = null
  const delivered = []
  watchClaudeAiTitle({
    getSessionId: () => sessionId,
    configDir: '/cfg',
    delays: [10, 20, 30, 40],
    read: (args) => { reads.push(args.sessionId); return title },
    onTitle: (value) => delivered.push(value),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} } },
    clearTimer: () => {},
  })
  assert.deepEqual(timers.map((t) => t.ms), [10])
  timers.shift().fn()
  assert.deepEqual(reads, [], 'no session id yet, so no file read')
  sessionId = SESSION
  timers.shift().fn()
  assert.deepEqual(reads, [SESSION])
  title = 'Fix login redirect loop'
  timers.shift().fn()
  assert.deepEqual(delivered, ['Fix login redirect loop'])
  assert.equal(timers.length, 0, 'stops after delivering')
})

test('Claude title watch stops when told to (manual rename or closed lane)', () => {
  const timers = []
  let stop = false
  const delivered = []
  watchClaudeAiTitle({
    getSessionId: () => SESSION,
    delays: [10, 20],
    read: () => 'Some title here',
    shouldStop: () => stop,
    onTitle: (value) => delivered.push(value),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return {} },
    clearTimer: () => {},
  })
  stop = true
  timers.shift().fn()
  assert.deepEqual(delivered, [])
  assert.equal(timers.length, 0)
})

test('Codex title model comes from the account catalog, not a hardcoded id', () => {
  const catalog = [{ id: 'gpt-5.6-luna', isDefault: true }]
  assert.equal(pickCodexTitleModel({ laneModel: 'gpt-5.6-sol', models: catalog }), 'gpt-5.6-luna')
  assert.equal(pickCodexTitleModel({ laneModel: 'gpt-5.6-luna', models: catalog }), 'gpt-5.6-luna')
  assert.equal(pickCodexTitleModel({ laneModel: 'custom-provider-model', models: [] }), 'custom-provider-model')
  assert.equal(pickCodexTitleModel({ laneModel: null, models: [] }), null)
  assert.match(codexTitlePrompt('fix it'), /Do not answer the request\.\nUser request:\nfix it$/)
})

function fakeCodexServer({ reply = 'Fix filtered bulk delete regression', fail = null, catalog = [{ id: 'gpt-5.6-luna', isDefault: true }] } = {}) {
  const calls = []
  const state = { ended: false, options: null }
  const factory = (options) => {
    state.options = options
    return {
      async start() { if (fail === 'start') throw new Error('spawn failed') },
      async request(method, params) {
        calls.push({ method, params })
        if (method === 'model/list') return { data: catalog }
        if (method === 'thread/start') return { thread: { id: 'ephemeral-1', ephemeral: params.ephemeral } }
        throw new Error(`unexpected ${method}`)
      },
      async startTurn(params) {
        calls.push({ method: 'turn/start', params })
        // Another thread's traffic must never leak into the title.
        options.onNotification('item/completed', { threadId: 'other', item: { type: 'agentMessage', text: 'Leaked text' } })
        if (reply) options.onNotification('item/completed', { threadId: 'ephemeral-1', item: { type: 'agentMessage', text: reply } })
        return 'turn-1'
      },
      async waitForTurn() { if (fail === 'turn') throw new Error('401') },
      end() { state.ended = true },
    }
  }
  return { factory, calls, state }
}

test('Codex title runs on a throwaway ephemeral thread with the catalog model', async () => {
  const fake = fakeCodexServer()
  const title = await generateCodexTitle({ task: 'the bulk delete ignores the filter', laneModel: 'gpt-5.6-sol', appServerFactory: fake.factory, args: ['app-server', '--stdio'] })
  assert.equal(title, 'Fix filtered bulk delete regression')
  const start = fake.calls.find((call) => call.method === 'thread/start')
  assert.equal(start.params.ephemeral, true)
  assert.equal(start.params.sandbox, 'read-only')
  assert.equal(start.params.approvalPolicy, 'never')
  assert.equal(start.params.model, 'gpt-5.6-luna')
  const turn = fake.calls.find((call) => call.method === 'turn/start')
  assert.equal(turn.params.threadId, 'ephemeral-1')
  assert.equal(turn.params.effort, 'low')
  assert.match(turn.params.input, /User request:\nthe bulk delete ignores the filter$/)
  assert.ok(!fake.calls.some((call) => call.method === 'thread/name/set'), 'the ephemeral thread is never renamed')
  assert.equal(fake.state.ended, true, 'the title App Server is always shut down')
  assert.equal(fake.state.options.cwd, os.tmpdir(), 'no repository cwd, so no repo instructions load')
})

test('Codex title failures return null and still shut the App Server down', async () => {
  for (const fail of ['start', 'turn']) {
    const fake = fakeCodexServer({ fail })
    assert.equal(await generateCodexTitle({ task: 'x', appServerFactory: fake.factory }), null)
    assert.equal(fake.state.ended, true)
  }
  const empty = fakeCodexServer({ reply: '' })
  assert.equal(await generateCodexTitle({ task: 'x', appServerFactory: empty.factory }), null)
  assert.equal(await generateCodexTitle({ task: '', appServerFactory: empty.factory }), null)
})

test('Hermes session_info_update forwards the title and adds nothing to the transcript', () => {
  const events = []
  const titles = []
  const mapper = new HermesEventMapper({ onEvent: (event) => events.push(event), onTitle: (title) => titles.push(title), sessionId: 's1' })
  mapper.push({ sessionId: 's1', update: { sessionUpdate: 'session_info_update', title: '  Summarize failing CI logs  ', updatedAt: '2026-12-14T00:00:00Z' } })
  mapper.push({ sessionId: 's1', update: { sessionUpdate: 'session_info_update', title: null } })
  mapper.push({ sessionId: 'other', update: { sessionUpdate: 'session_info_update', title: 'Wrong session' } })
  assert.deepEqual(titles, ['Summarize failing CI logs'])
  assert.deepEqual(events, [])
})

test('native titles keep up to eight words within the tab budget', () => {
  assert.equal(cleanNativeTerminalName('Terminal autonames model selection'), 'Terminal autonames model selection')
  assert.equal(cleanNativeTerminalName('"Title: Add OAuth login."'), 'Add OAuth login')
  assert.equal(cleanNativeTerminalName('A very long generated title that keeps going on and on past budget'), 'A very long generated title that keeps going')
  assert.equal(cleanNativeTerminalName('修复登录'), '修复登录')
  assert.equal(cleanNativeTerminalName('Terminal'), null)
  assert.equal(cleanNativeTerminalName('Error contacting model'), null)
  assert.equal(cleanNativeTerminalName('Rotate sk-proj-abcdefghijklmnop key'), null)
  // Observed Hermes titles in thinkpool's profile that describe scaffolding or refuse.
  assert.equal(cleanNativeTerminalName("I understand you'd like a title for this conversation, but I should be transp..."), null)
  assert.equal(cleanNativeTerminalName('Worker Sub-Terminal Role Initialization'), null)
  assert.equal(cleanNativeTerminalName('Terminal Role and Verification Report'), null)
  assert.equal(cleanNativeTerminalName('Cross-Platform Startup State Validation'), 'Cross-Platform Startup State Validation')
  assert.equal(cleanNativeTerminalName('Delta check on parent lane shared-root fixes'), 'Delta check on parent lane shared-root fixes')
})
