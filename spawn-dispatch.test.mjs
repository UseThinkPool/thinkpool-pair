import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('a worker opens directly after one approval', () => {
  const bridge = readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
  const claude = readFileSync(new URL('./claude-session.mjs', import.meta.url), 'utf8')
  const spawn = bridge.match(/'spawn_terminal',[\s\S]*?async \(args\) => \{[\s\S]*?\/\/ Tier C\+ — CLOSE a lane/)?.[0] || ''
  assert.match(spawn, /authorizeDirectDispatch/)
  assert.ok(spawn.indexOf('authorizeDirectDispatch') < spawn.indexOf('openStructured'))
  // Asking terminals need a person's approval for their first worker (2026-12-29). It
  // comes first, so the caps are checked against the room as it is after the wait.
  const approval = spawn.indexOf('approveOpeningWorkers(args)')
  assert.ok(approval > -1 && approval < spawn.indexOf('dispatchContext(now)'))
  assert.match(bridge, /mode: worker \? 'bypassPermissions'/)
  assert.match(spawn, /spawned workers always run autonomously in bypassPermissions/)
  const spawnHook = claude.match(/if \(toolName === 'mcp__thinkpool__spawn_terminal'\) \{[\s\S]*?\n {4}\}\n/)?.[0] || ''
  assert.match(spawnHook, /if \(mode !== 'bypassPermissions'\) \{[\s\S]*requestPermission/)
  assert.match(spawnHook, /permissionDecision: 'allow'/)
  assert.doesNotMatch(claude, /Spawned workers are always autonomous in bypassPermissions/)
  assert.match(claude, /Worker and review permissions come from their actual runtime/)

  assert.match(bridge, /currentBridgeId: BRIDGE_ID, reason: 'bridge_restarted'/)
  assert.match(bridge, /await cancelRestoredDurablePermissions\(\)/)
  assert.match(bridge, /if \(restoredPermissionCleanupPending\) void cancelRestoredDurablePermissions\(\)/)
})
