import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { commandOnPath, installedAgentCommands } from './agent-detect.mjs'

test('room and account announcers share PATH-based installed-agent detection', () => {
  const fsImpl = { existsSync: (p) => p === '/tools/codex' || p === '/tools/claude' }
  const options = { env: { PATH: '/empty:/tools' }, platform: 'darwin', fsImpl }
  assert.equal(commandOnPath('codex', options), true)
  assert.equal(commandOnPath('gemini', options), false)
  assert.deepEqual(installedAgentCommands(options).slice(0, 2), ['claude', 'codex'])
})

test('Windows detection respects PATHEXT', () => {
  const fsImpl = { existsSync: (p) => p === 'C:\\tools/codex.CMD' }
  assert.equal(commandOnPath('codex', {
    env: { PATH: 'C:\\tools', PATHEXT: '.EXE;.CMD' },
    platform: 'win32',
    fsImpl,
  }), true)
})

test('the account supervisor detects every human-pickable runtime, including Antigravity (agy)', async () => {
  const { KNOWN_AGENT_COMMANDS } = await import('./agent-detect.mjs')
  const { PICKER_AGENT_COMMANDS } = await import('./agent-visibility.mjs')
  // The dashboard's Available runtimes comes from this list, not the room bridge's.
  for (const command of PICKER_AGENT_COMMANDS) assert.ok(KNOWN_AGENT_COMMANDS.includes(command), command)
})
