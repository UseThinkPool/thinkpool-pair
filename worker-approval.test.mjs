import test from 'node:test'
import assert from 'node:assert/strict'
import { approveWorkers, isWorkerOpenTool, WORKER_APPROVAL_TOOL } from './spawned-lane-policy.mjs'
import { reachesLocalRoom } from './pair-bus.mjs'

const asker = (answers) => { const cards = []; return { cards, raise: async (req) => { cards.push(req); const next = answers.shift(); if (next instanceof Error) throw next; return next } } }

test('one approval covers a terminal, and a refusal does not', async () => {
  for (const mode of ['default', 'acceptEdits', 'plan']) {
    const entry = { mode }
    const { cards, raise } = asker(['deny', new Error('no card path'), undefined, 'allow'])
    let saved = 0
    const ask = () => approveWorkers(entry, { input: { name: 'Tests', task: 'run them', provider: 'secret-id' }, raise, onApproved: () => { saved++ } })
    for (let i = 0; i < 3; i++) assert.equal(await ask(), 'deny', mode)
    assert.equal(entry.workersApproved, undefined)
    assert.equal(await ask(), 'allow')
    assert.equal(await ask(), 'allow')
    assert.equal(cards.length, 4)
    assert.equal(saved, 1)
    assert.deepEqual(cards[0], { toolName: WORKER_APPROVAL_TOOL, input: { name: 'Tests', task: 'run them' }, risk: 'high' })
    assert.equal(await approveWorkers({ mode, workersApproved: true }, { raise: assert.fail }), 'allow', 'a restored approval still holds')
  }
})

test('workers opened together share one card, and bypass never asks', async () => {
  const entry = { mode: 'default' }
  const { cards, raise } = asker(['allow'])
  assert.deepEqual(await Promise.all([1, 2, 3].map(() => approveWorkers(entry, { raise }))), ['allow', 'allow', 'allow'])
  assert.equal(cards.length, 1)
  assert.equal(await approveWorkers({ mode: 'bypassPermissions' }, { raise: assert.fail }), 'allow')
  const switched = { mode: 'default' }
  assert.equal(await approveWorkers(switched, { raise: async () => { switched.mode = 'bypassPermissions'; return 'allow' } }), 'allow')
  assert.equal(switched.workersApproved, undefined, 'switching to bypass is not an approval for later')
})

test('every runtime\'s name for the worker tool is recognised', () => {
  for (const name of ['spawn_terminal', 'mcp__thinkpool__spawn_terminal', 'mcp_thinkpool_spawn_terminal', 'thinkpool_spawn_terminal', 'thinkpool/spawn_terminal', 'thinkpool.spawn_terminal']) assert.equal(isWorkerOpenTool(name), true, name)
  for (const name of ['open_main_terminal', 'close_terminal', 'respawn_terminal', '', null]) assert.equal(isWorkerOpenTool(name), false, String(name))
})

test('in a shared room only the owner\'s own message reaches rooms the partner is not in', () => {
  const reach = (author, partnerUid, targetPartnerUid) => reachesLocalRoom({ author, partnerUid, targetPartnerUid })
  assert.equal(reach('owner', 'ann', undefined), true)
  assert.equal(reach('owner', 'ann', 'bo'), true)
  for (const author of ['other', 'none', undefined]) {
    assert.equal(reach(author, 'ann', 'ann'), true, 'both people are already in it')
    assert.equal(reach(author, 'ann', undefined), false, 'the owner\'s solo room')
    assert.equal(reach(author, 'ann', 'bo'), false, 'another partner\'s room')
  }
  assert.equal(reach('none', undefined, undefined), true, 'a worker in a solo room')
  assert.equal(reach('other', undefined, undefined), false, 'someone who joined moments ago')
})
