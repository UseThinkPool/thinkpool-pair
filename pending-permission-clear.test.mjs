import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// bridge.mjs executes on import, so load only the two self-contained resolvers
// and exercise them with fake pending entries and observable side effects.
// Listed in run-tests.mjs SOURCE_SHAPE_TESTS (the packed artifact is minified).
const source = readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
const extract = (name) => source.match(new RegExp(`function ${name}\\(s\\) \\{[\\s\\S]*?\\n\\}`))?.[0] || ''
const makeAllowPending = new Function('bcast', 'cancelPendingDurablePermissions', `${extract('allowPending')}\nreturn allowPending`)
const acceptEditTools = source.match(/const ACCEPT_EDIT_TOOLS = new Set\(\[([^\]]+)\]\)/)?.[1]
const makeAcceptEditsPending = new Function('bcast', 'cancelPendingDurablePermissions', 'ACCEPT_EDIT_TOOLS', `${extract('acceptEditsPending')}\nreturn acceptEditsPending`)

const pendingCard = (id, payload, resolved) => ({ payload: { id, ...payload }, resolve: (decision) => resolved.push([id, decision]), timer: null })
const harness = (cards) => {
  const resolved = []
  const broadcasts = []
  const cancels = []
  const notifier = []
  const pending = new Map(cards.map((card) => [card.id, pendingCard(card.id, card.payload, resolved)]))
  const s = { id: 'term-1', pending, permNotifier: { resolve: (id) => notifier.push(id) } }
  const deps = {
    bcast: (event, payload) => broadcasts.push({ event, payload }),
    cancelPendingDurablePermissions: (session, ids, reason) => cancels.push({ session, ids, reason }),
  }
  return { s, resolved, broadcasts, cancels, notifier, deps }
}

test('bypass clears only ordinary tool cards and retracts exactly those ids', () => {
  const cards = [
    { id: 'bash', payload: { toolName: 'Bash', risk: 'medium' } },
    { id: 'edit', payload: { toolName: 'Write', risk: 'medium' } },
    { id: 'plan', payload: { toolName: 'ExitPlanMode', risk: 'plan' } },
    { id: 'ask', payload: { toolName: 'AskUserQuestion', risk: 'ask' } },
    { id: 'dispatch', payload: { toolName: 'mcp__thinkpool__spawn_terminal', risk: 'high', answerFormat: 'dispatch' } },
  ]
  const { s, resolved, broadcasts, cancels, notifier, deps } = harness(cards)
  makeAllowPending(deps.bcast, deps.cancelPendingDurablePermissions)(s)
  assert.deepEqual(resolved, [['bash', 'allow'], ['edit', 'allow']])
  assert.deepEqual([...s.pending.keys()], ['plan', 'ask', 'dispatch'])
  assert.deepEqual(broadcasts, [
    { event: 'code-perm', payload: { term: 'term-1', id: 'bash', decision: 'allow', name: 'agent' } },
    { event: 'code-perm', payload: { term: 'term-1', id: 'edit', decision: 'allow', name: 'agent' } },
  ])
  assert.deepEqual(cancels, [{ session: s, ids: ['bash', 'edit'], reason: 'permission_aborted' }])
  assert.deepEqual(notifier, ['bash', 'edit'])
})

test('acceptEdits clears only non-high edit cards and retracts exactly those ids', () => {
  const cards = [
    { id: 'write', payload: { toolName: 'Write', risk: 'medium' } },
    { id: 'edit', payload: { toolName: 'Edit', risk: 'network' } },
    { id: 'multi', payload: { toolName: 'MultiEdit', risk: 'low' } },
    { id: 'notebook', payload: { toolName: 'NotebookEdit', risk: 'medium' } },
    { id: 'bash', payload: { toolName: 'Bash', risk: 'medium' } },
    { id: 'high-write', payload: { toolName: 'Write', risk: 'high' } },
    { id: 'plan', payload: { toolName: 'Write', risk: 'plan' } },
    { id: 'ask', payload: { toolName: 'Write', risk: 'ask' } },
    { id: 'dispatch', payload: { toolName: 'Write', risk: 'medium', answerFormat: 'dispatch' } },
  ]
  const { s, resolved, broadcasts, cancels, notifier, deps } = harness(cards)
  makeAcceptEditsPending(deps.bcast, deps.cancelPendingDurablePermissions, new Set(acceptEditTools.split(',').map((v) => v.trim().replace(/^'|'$/g, ''))))(s)
  assert.deepEqual(resolved, [['write', 'allow'], ['edit', 'allow'], ['multi', 'allow'], ['notebook', 'allow']])
  assert.deepEqual([...s.pending.keys()], ['bash', 'high-write', 'plan', 'ask', 'dispatch'])
  assert.deepEqual(broadcasts.map((item) => item.payload.id), ['write', 'edit', 'multi', 'notebook'])
  assert.ok(broadcasts.every((item) => item.event === 'code-perm' && item.payload.decision === 'allow' && item.payload.name === 'agent'))
  assert.deepEqual(cancels, [{ session: s, ids: ['write', 'edit', 'multi', 'notebook'], reason: 'permission_aborted' }])
  assert.deepEqual(notifier, ['write', 'edit', 'multi', 'notebook'])
})

test('an empty pending map or a map with no clearable cards emits nothing', () => {
  const { s, broadcasts, cancels, deps } = harness([
    { id: 'plan', payload: { toolName: 'ExitPlanMode', risk: 'plan' } },
    { id: 'ask', payload: { toolName: 'AskUserQuestion', risk: 'ask' } },
  ])
  makeAllowPending(deps.bcast, deps.cancelPendingDurablePermissions)(s)
  assert.deepEqual(broadcasts, [])
  assert.deepEqual(cancels, [])
  assert.equal(s.pending.size, 2)
})
