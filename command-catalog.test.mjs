import test from 'node:test'
import assert from 'node:assert/strict'
import { commandCatalogForRuntime, commandHelpLine, normalizePermissionMode, reconcileCommandCatalog } from './command-catalog.mjs'

test('shared catalogs are runtime-specific and keep argument hints plus routes', () => {
  const claude = commandCatalogForRuntime('claude', [
    { name: '/ship', description: 'Claude project skill' },
    { name: '/flow', description: 'persisted compatibility alias' },
  ])
  const codex = commandCatalogForRuntime('codex', [
    { name: '/ship', description: 'foreign restored command' },
    { name: '/flow', description: 'persisted compatibility alias' },
  ])
  const hermes = commandCatalogForRuntime('hermes', [
    { name: '/credits', description: 'Nous balance' },
    { name: '/compress', description: 'Hermes native compression' },
    { name: '/flow', description: 'persisted compatibility alias' },
    { name: '/reasoning', description: 'legacy Hermes effort', inputHint: 'level' },
  ])
  // Claude parity (2026-09-26): steer, fast mode, plan-limit /credits and /review are room controls.
  assert.equal(claude.find((item) => item.name === '/credits')?.route, 'credits')
  assert.equal(claude.find((item) => item.name === '/steer')?.inputHint, 'prompt')
  assert.equal(claude.find((item) => item.name === '/fast')?.inputHint, 'on | off | status')
  assert.equal(claude.find((item) => item.name === '/review')?.route, 'runtime')
  assert.equal(claude.find((item) => item.name === '/ship')?.description, 'Claude project skill')
  assert.equal(codex.find((item) => item.name === '/credits')?.route, 'credits')
  assert.equal(codex.some((item) => item.name === '/ship'), false)
  assert.equal(codex.find((item) => item.name === '/steer')?.inputHint, 'prompt')
  assert.equal(codex.find((item) => item.name === '/diff')?.description, 'Git changes and branch status')
  assert.deepEqual(
    { route: codex.find((item) => item.name === '/find')?.route, inputHint: codex.find((item) => item.name === '/find')?.inputHint },
    { route: 'control', inputHint: 'query' },
  )
  assert.equal(codex.find((item) => item.name === '/review')?.route, 'runtime')
  assert.deepEqual(
    { route: codex.find((item) => item.name === '/fast')?.route, inputHint: codex.find((item) => item.name === '/fast')?.inputHint },
    { route: 'control', inputHint: 'on | off | status' },
  )
  assert.equal(hermes.find((item) => item.name === '/credits')?.route, 'runtime')
  assert.equal(hermes.find((item) => item.name === '/compress')?.route, 'runtime')
  assert.equal(hermes.some((item) => item.name === '/reasoning'), false)
  assert.equal(hermes.some((item) => item.name === '/review'), false)
  for (const commands of [claude, codex, hermes]) {
    assert.equal(commands.some((item) => item.name === '/flow'), false)
  }
  assert.match(commandHelpLine(codex), /\/mode <normal \| auto-accept \| plan \| bypass>/)
})

test('permission aliases preserve exact room modes', () => {
  assert.equal(normalizePermissionMode('normal'), 'default')
  assert.equal(normalizePermissionMode('auto-accept'), 'acceptEdits')
  assert.equal(normalizePermissionMode('plan'), 'plan')
  assert.equal(normalizePermissionMode('bypass'), 'bypassPermissions')
  assert.equal(normalizePermissionMode('review'), null)
})

test('an identical reconstructed catalog is deduped without swallowing the system lifecycle latch', () => {
  const catalog = [{ name: '/queue', description: 'Run next', inputHint: 'prompt' }]
  let writes = 0
  let warm = 0
  const duplicate = reconcileCommandCatalog({
    current: catalog,
    incoming: [...catalog],
    onChanged: () => { writes++ },
    onLifecycle: () => { warm++ },
  })
  assert.equal(duplicate, true)
  assert.equal(writes, 0)
  assert.equal(warm, 1, 'warm/recap/auto-resume latches must still receive the system event')
})

test('a changed catalog replaces persisted metadata and still runs lifecycle work once', () => {
  let stored = null
  let lifecycle = 0
  const incoming = [{ name: '/reasoning', description: 'Session effort', inputHint: 'level' }]
  assert.equal(reconcileCommandCatalog({ current: ['/help'], incoming, onChanged: (next) => { stored = next }, onLifecycle: () => { lifecycle++ } }), false)
  assert.deepEqual(stored, incoming)
  assert.equal(lifecycle, 1)
})
