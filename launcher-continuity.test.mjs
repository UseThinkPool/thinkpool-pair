import test from 'node:test'
import assert from 'node:assert/strict'
import { stripVTControlCharacters } from 'node:util'
import { runLauncher } from './launcher.mjs'

const state = {
  loggedIn: true,
  email: 'owner@example.com',
  agents: [],
  accountSvc: true,
  serviceVersion: '1.2.3',
  platform: 'darwin',
  provider: 'Anthropic (default)',
  cwd: '/tmp',
  version: '1.2.2',
}

function scriptedIo(answers) {
  let index = 0
  return {
    print: () => {},
    ask: async () => {
      assert.ok(index < answers.length, 'launcher asked an unexpected extra question')
      return answers[index++]
    },
    consumed: () => index,
  }
}

test('confirmed update hands the menu to the verified runtime without a shell exit pause', async () => {
  const io = scriptedIo(['1'])
  let handoffs = 0
  await runLauncher({
    state,
    io,
    actions: {
      restartUpdateService: async () => true,
      relaunchLauncher: async () => { handoffs += 1; return true },
    },
  })
  assert.equal(handoffs, 1)
  assert.equal(io.consumed(), 1)
})

test('failed launcher handoff stays in the menu and can quit normally', async () => {
  const io = scriptedIo(['1', '', '4'])
  let handoffs = 0
  await runLauncher({
    state,
    io,
    actions: {
      restartUpdateService: async () => true,
      relaunchLauncher: async () => { handoffs += 1; return false },
    },
  })
  assert.equal(handoffs, 1)
  assert.equal(io.consumed(), 3)
})

test('keep-awake requires explicit confirmation and says the display may still turn off', async () => {
  const answers = ['2', '3', 'y', '4', '', '3']
  let answer = 0
  let enabled = null
  let output = ''
  await runLauncher({
    state: { ...state, accountSvc: false, keepAwake: false },
    io: {
      print: (text) => { output += text + '\n' },
      ask: async () => answers[answer++],
    },
    actions: {
      setKeepAwake: async (choice) => { enabled = choice.enabled },
    },
  })
  const visibleOutput = stripVTControlCharacters(output).replace(/\s+/g, ' ')
  assert.equal(enabled, true)
  assert.match(visibleOutput, /Important: keep-awake changes this computer’s power behavior/)
  assert.match(visibleOutput, /does NOT keep the screen on/i)
  assert.match(visibleOutput, /display dimming, screen locking, and display sleep continue/i)
  assert.equal(answer, answers.length)
})

test('the always-on install is blocked without an installed agent and explains that BYOK is not one', async () => {
  const answers = ['1', '', '3']
  let answer = 0
  let served = false
  let output = ''
  await runLauncher({
    state: { ...state, accountSvc: false, agents: [] },
    io: {
      print: (text) => { output += text + '\n' },
      ask: async () => answers[answer++],
    },
    actions: {
      installService: async () => { served = true; return true },
    },
  })
  const visibleOutput = stripVTControlCharacters(output).replace(/\s+/g, ' ')
  assert.equal(served, false)
  assert.match(visibleOutput, /No coding agent is ready on this computer/)
  assert.match(visibleOutput, /Claude Code.*Codex.*Hermes/)
  assert.match(visibleOutput, /BYOK does not replace the agent/i)
  assert.equal(answer, answers.length)
})
