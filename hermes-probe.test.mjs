import test from 'node:test'
import assert from 'node:assert/strict'
import { probeHermesRuntime } from './hermes-probe.mjs'

test('Hermes probe requires ACP health plus a healthy, unchanged and allowlisted delegation block', () => {
  const calls = []
  const good = probeHermesRuntime({ execFile: (_command, args) => {
    calls.push(args.join(' '))
    if (args[0] === '--version') return 'Hermes Agent v0.18.2\n'
    if (args[0] === 'config') return "Config: /tmp/thinkpool/config.yaml\nModel: {'default': 'openai/gpt-5.6-luna', 'provider': 'nous'}\n"
    if (args[0] === 'acp') return 'Hermes ACP check OK\n'
    if (args[1] === 'list') return "[pre_tool_call]\n matcher='^(delegate_task|terminal)$' (✓ allowed)\n"
    if (args[1] === 'doctor') return 'All shell hooks look healthy.\n'
    if (args.includes('terminal')) return 'stdout: {"action":"block","message":"thinkpool catastrophic-command guard received no terminal command and failed closed."}\n'
    return 'stdout: {"action":"block","message":"thinkpool blocks hidden Hermes delegation."}\n'
  } })
  assert.equal(good.available, true)
  assert.equal(good.version, '0.18.2')
  assert.equal(calls.length, 7)

  const unsafe = probeHermesRuntime({ execFile: (_command, args) => args[1] === 'list' ? 'not allowlisted' : args[0] === '--version' ? 'Hermes Agent v0.18.2' : args[0] === 'config' ? "Model: {'provider': 'nous'}" : args[0] === 'acp' ? 'ok' : '{"action":"block","message":"thinkpool blocks hidden Hermes delegation."}' })
  assert.equal(unsafe.available, false)

  const modified = probeHermesRuntime({ execFile: (_command, args) => {
    if (args[0] === '--version') return 'Hermes Agent v0.18.2'
    if (args[0] === 'config') return "Model: {'provider': 'nous'}"
    if (args[0] === 'acp') return 'ok'
    if (args[1] === 'list') return "[pre_tool_call]\n matcher='^(delegate_task|terminal)$' (✓ allowed)\n"
    if (args[1] === 'doctor') return '⚠ script modified since approval\n1 issue(s) found.'
    if (args.includes('terminal')) return '{"action":"block","message":"thinkpool catastrophic-command guard failed closed."}'
    return '{"action":"block","message":"thinkpool blocks hidden Hermes delegation."}'
  } })
  assert.equal(modified.available, false)
  assert.match(modified.reason, /healthy, unchanged/)
})

test('Hermes probe can target the dedicated profile without trusting a wrapper', () => {
  const calls = []
  const result = probeHermesRuntime({ command: 'hermes', prefixArgs: ['-p', 'thinkpool'], execFile: (_command, args) => {
    calls.push(args)
    if (args.at(-1) === '--version') return 'Hermes Agent v0.18.2\n'
    if (args.includes('config')) return "Model: {'provider': 'nous'}"
    if (args.includes('list')) return "[pre_tool_call]\n matcher='^(delegate_task|terminal)$' (✓ allowed)\n"
    if (args.includes('doctor')) return 'All shell hooks look healthy.\n'
    if (args.includes('test') && args.includes('terminal')) return '{"action":"block","message":"thinkpool catastrophic-command guard failed closed."}'
    if (args.includes('test')) return '{"action":"block","message":"thinkpool blocks hidden Hermes delegation."}'
    return 'Hermes ACP check OK\n'
  } })
  assert.equal(result.available, true)
  assert.ok(calls.every((args) => args[0] === '-p' && args[1] === 'thinkpool'))
})

test('Hermes probe rejects a healthy ACP profile routed through Codex', () => {
  const result = probeHermesRuntime({ execFile: (_command, args) => {
    if (args[0] === '--version') return 'Hermes Agent v0.18.2\n'
    if (args[0] === 'config') return "Model: {'default': 'gpt-5.6-sol', 'provider': 'openai-codex'}"
    throw new Error('provider drift must stop before ACP startup')
  } })
  assert.equal(result.available, false)
  assert.match(result.reason, /not pinned to Nous Portal/)
})
