import test from 'node:test'
import assert from 'node:assert/strict'
import { CLAUDE_COMMAND_EXCLUSIONS, normalizeClaudeCommandCatalog } from './claude-command-catalog.mjs'

test('Claude 2.1.206 init is normalized to bridge controls plus installed skills', () => {
  const commands = normalizeClaudeCommandCatalog({
    slashCommands: ['agents', 'compact', 'model', 'clear', 'usage', 'ship', 'frontend-design:frontend-design', 'doctor', 'review'],
    skills: ['ship', 'frontend-design:frontend-design'],
  })
  assert.deepEqual(commands, [
    { name: '/clear', description: 'clear context · confirms' },
    { name: '/compact', description: 'compact context' },
    { name: '/model', description: 'pick model — opens selector' },
    { name: '/usage', description: 'session usage and provider limits' },
    { name: '/frontend-design:frontend-design', description: 'Run installed Claude skill: /frontend-design:frontend-design' },
    { name: '/ship', description: 'Run installed Claude skill: /ship' },
  ])
})

test('interactive, profile, diagnostics, credential, and hidden-agent commands are never surfaced', () => {
  const excluded = Object.values(CLAUDE_COMMAND_EXCLUSIONS).flat()
  const commands = normalizeClaudeCommandCatalog({ slashCommands: excluded, skills: excluded })
  assert.deepEqual(commands.map((command) => command.name), ['/clear', '/compact', '/model', '/usage'])
})

test('future object-shaped command metadata preserves descriptions and argument hints', () => {
  const commands = normalizeClaudeCommandCatalog({
    slashCommands: [{ name: '/deploy', description: 'Deploy the selected target', input: { hint: 'preview | production' } }],
    skills: ['deploy'],
  })
  assert.deepEqual(commands.at(-1), {
    name: '/deploy',
    description: 'Deploy the selected target',
    inputHint: 'preview | production',
  })
})

test('an unclassified raw slash command stays hidden even when its syntax is valid', () => {
  const commands = normalizeClaudeCommandCatalog({ slashCommands: ['mystery'], skills: [] })
  assert.ok(!commands.some((command) => command.name === '/mystery'))
})

test('native /recap is a bridge-owned room control in Claude lanes only', async () => {
  const { normalizeClaudeCommandCatalog } = await import('./claude-command-catalog.mjs')
  const { commandCatalogForRuntime } = await import('./command-catalog.mjs')
  // Bridge controls are owned by the shared room catalog, never echoed from the
  // native list; the bridge checks the CLI really has /recap before running it.
  const native = normalizeClaudeCommandCatalog({ slashCommands: ['recap', 'compact', 'doctor'], skills: [] })
  assert.ok(!native.some((item) => item.name === '/doctor'))
  assert.ok(!CLAUDE_COMMAND_EXCLUSIONS.unsafeInteractive.includes('recap'))
  assert.ok(commandCatalogForRuntime('claude', native).some((item) => item.name === '/recap'))
  assert.ok(!commandCatalogForRuntime('codex', []).some((item) => item.name === '/recap'))
  assert.ok(!commandCatalogForRuntime('hermes', []).some((item) => item.name === '/recap'))
})
