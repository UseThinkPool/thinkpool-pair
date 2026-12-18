import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { beginDispatchLease, finishDispatchLease, isDispatchLeaseCurrent, supersedeDispatchLease } from './dispatch-lease.mjs'

test('only one runtime choice can await dispatch approval per terminal', () => {
  const entry = {}
  const codex = beginDispatchLease(entry, 'codex-card')
  assert.equal(codex.ok, true)
  assert.equal(beginDispatchLease(entry, 'claude-card').code, 'dispatch_pending')
  assert.equal(isDispatchLeaseCurrent(entry, codex.lease), true)
})

test('a newer turn fences a late approval for the superseded runtime choice', () => {
  const entry = {}
  const codex = beginDispatchLease(entry, 'codex-card').lease

  assert.equal(supersedeDispatchLease(entry), codex)
  const claude = beginDispatchLease(entry, 'claude-card').lease

  // Exact incident ordering: the old Codex card is approved after the newer
  // Claude choice exists. Durable validity cannot make the old intent current.
  assert.equal(isDispatchLeaseCurrent(entry, codex), false)
  assert.equal(isDispatchLeaseCurrent(entry, claude), true)
  assert.equal(finishDispatchLease(entry, codex), false)
  assert.equal(isDispatchLeaseCurrent(entry, claude), true)
  assert.equal(finishDispatchLease(entry, claude), true)
})

test('spawn execution is direct while legacy approval leases are still superseded', () => {
  const bridge = readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
  const claude = readFileSync(new URL('./claude-session.mjs', import.meta.url), 'utf8')
  const spawn = bridge.match(/'spawn_terminal',[\s\S]*?async \(args\) => \{[\s\S]*?\/\/ Tier C\+ — CLOSE a lane/)?.[0] || ''
  assert.match(spawn, /authorizeDirectDispatch/)
  assert.doesNotMatch(spawn, /requestDispatchApproval|beginDispatchLease|isDispatchLeaseCurrent/)
  assert.ok(spawn.indexOf('authorizeDirectDispatch') < spawn.indexOf('openStructured'))
  assert.match(bridge, /mode: worker \? 'bypassPermissions'/)
  assert.match(spawn, /spawned workers always run autonomously in bypassPermissions/)
  const spawnHook = claude.match(/if \(toolName === 'mcp__thinkpool__spawn_terminal'\) \{\s*return \{[^\n]+\}\s*\}/)?.[0] || ''
  assert.match(spawnHook, /permissionDecision: 'allow'/)
  assert.doesNotMatch(spawnHook, /escalating|request|permissionDecision: 'ask'/)
  assert.doesNotMatch(claude, /Spawned workers are always autonomous in bypassPermissions/)
  assert.match(claude, /Worker and review permissions come from their actual runtime/)

  const turn = bridge.match(/event: 'code-turn'[\s\S]*?event: 'code-perm'/)?.[0] || ''
  assert.match(turn, /supersedePendingDispatch\(s\)/)
  assert.doesNotMatch(turn, /bcast\('code-perm', \{ term: payload\.term, id: supersededDispatchId/)
  assert.match(bridge, /cancelPendingDurablePermissions\(s, \[lease\.permissionId\], 'dispatch_superseded', true\)/)
  assert.match(bridge, /currentBridgeId: BRIDGE_ID, reason: 'bridge_restarted'/)
  assert.match(bridge, /await cancelRestoredDurablePermissions\(\)/)
  assert.match(bridge, /if \(restoredPermissionCleanupPending\) void cancelRestoredDurablePermissions\(\)/)
})
