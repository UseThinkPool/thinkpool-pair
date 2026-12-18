import assert from 'node:assert/strict'
import test from 'node:test'
import { agentVisibilityStates, loadHiddenAgentCommands, setAgentPickerVisibility } from './agent-visibility.mjs'

const memoryFs = (initial = null) => {
  let value = initial
  return {
    readFileSync: () => {
      if (value == null) throw new Error('missing')
      return value
    },
    mkdirSync: () => {},
    writeFileSync: (_file, next) => { value = next },
    chmodSync: () => {},
    value: () => value,
  }
}

test('installed runtimes default to visible and preserve picker order', () => {
  assert.deepEqual(agentVisibilityStates(['thinkpool', 'codex', 'claude', 'aider'], { hidden: new Set() }), [
    { cmd: 'claude', enabled: true },
    { cmd: 'codex', enabled: true },
    { cmd: 'thinkpool', enabled: true },
  ])
})

test('visibility persists without treating hidden as uninstalled', () => {
  const fsImpl = memoryFs()
  const result = setAgentPickerVisibility('claude', false, {
    installed: ['claude', 'codex', 'thinkpool'],
    file: '/prefs/agents.json',
    fsImpl,
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.agents, [
    { cmd: 'claude', enabled: false },
    { cmd: 'codex', enabled: true },
    { cmd: 'thinkpool', enabled: true },
  ])
  assert.deepEqual([...loadHiddenAgentCommands({ file: '/prefs/agents.json', fsImpl })], ['claude'])
})

test('the final visible runtime cannot be hidden', () => {
  const fsImpl = memoryFs(JSON.stringify({ hidden: ['claude', 'thinkpool'] }))
  const result = setAgentPickerVisibility('codex', false, {
    installed: ['claude', 'codex', 'thinkpool'],
    file: '/prefs/agents.json',
    fsImpl,
  })
  assert.deepEqual(result, { ok: false, error: 'keep at least one agent in the terminal picker' })
})

test('a corrupt all-hidden preference recovers one visible runtime', () => {
  assert.deepEqual(agentVisibilityStates(['claude', 'codex'], {
    hidden: new Set(['claude', 'codex']),
  }), [
    { cmd: 'claude', enabled: true },
    { cmd: 'codex', enabled: false },
  ])
})
