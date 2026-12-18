import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyFlowScope,
  collectFlowScopeEvidence,
  normalizeFlowScopePaths,
} from './scope-evidence.mjs'

test('scope paths are bounded repo-relative files or explicit directory prefixes', () => {
  assert.deepEqual(normalizeFlowScopePaths([
    'bridge/flow-receipt.mjs',
    'src/pages/code/**',
    'tests/flow-receipt-render.test.mjs',
  ]), [
    'bridge/flow-receipt.mjs',
    'src/pages/code/**',
    'tests/flow-receipt-render.test.mjs',
  ])
  for (const unsafe of [
    ['/Users/max/private.txt'],
    ['../private.txt'],
    ['src/**/secret.js'],
    ['.env'],
    ['src/pages/code'],
  ]) {
    assert.throws(() => normalizeFlowScopePaths(unsafe), /scope path/i)
  }
})

test('changed files are compared mechanically with exact files and directory prefixes', () => {
  assert.deepEqual(classifyFlowScope({
    declared: ['bridge/flow-receipt.mjs', 'src/pages/code/**'],
    changed: ['bridge/flow-receipt.mjs', 'src/pages/code/structured.jsx'],
  }), {
    declared: ['bridge/flow-receipt.mjs', 'src/pages/code/**'],
    changed: ['bridge/flow-receipt.mjs', 'src/pages/code/structured.jsx'],
    unexpected: [],
    held: true,
  })
  assert.deepEqual(classifyFlowScope({
    declared: ['bridge/flow-receipt.mjs'],
    changed: ['bridge/flow-receipt.mjs', 'bridge/bridge.mjs'],
  }).unexpected, ['bridge/bridge.mjs'])
})

test('observed reads and successful verification commands stay bounded and repo-safe', () => {
  const log = [
    { kind: 'assistant', blocks: [
      { type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: '/repo/src/App.jsx' } },
      { type: 'tool_use', id: 'check-1', name: 'Bash', input: { command: 'npm test -- --run flow' } },
      { type: 'tool_use', id: 'bad-check', name: 'Bash', input: { command: 'npm test -- --run secret' } },
      { type: 'tool_use', id: 'private-check', name: 'Bash', input: { command: 'API_KEY=do-not-share npm test -- --run flow' } },
    ] },
    { kind: 'tool_result', toolUseId: 'check-1', isError: false },
    { kind: 'tool_result', toolUseId: 'bad-check', isError: true },
    { kind: 'tool_result', toolUseId: 'private-check', isError: false },
  ]
  assert.deepEqual(collectFlowScopeEvidence({
    log,
    repoRoot: '/repo',
    declared: ['src/App.jsx'],
    changed: ['src/App.jsx'],
  }), {
    declared: ['src/App.jsx'],
    read: ['src/App.jsx'],
    changed: ['src/App.jsx'],
    verified: ['npm test -- --run flow'],
    unexpected: [],
    held: true,
  })
})
