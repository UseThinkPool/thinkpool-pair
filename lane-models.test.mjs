import test from 'node:test'
import assert from 'node:assert/strict'
import { codexSpawnModelFor, flowLaneModelFor } from './lane-models.mjs'
import { codexModelsFromNativeList } from './codex-session.mjs'

delete process.env.TP_FLOW_CODEX_LANE_MODEL

// Observed model/list answers. The free one is a real account on Codex 0.180.0.
const free = codexModelsFromNativeList([
  { model: 'gpt-reserve', hidden: true },
  { model: 'gpt-6-luna', isDefault: true, hidden: false },
  { model: 'gpt-5.6-luna', hidden: false },
])
const paid = codexModelsFromNativeList(['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna']
  .map((model) => ({ model, isDefault: model === 'gpt-6.2-sol' })))

test('a configured model the plan does not include opens on the account default', () => {
  assert.equal(codexSpawnModelFor('gpt-5.6-sol', free), 'gpt-6-luna')
  assert.equal(codexSpawnModelFor('gpt-5.6-sol', paid), 'gpt-6.2-sol')
  assert.equal(codexSpawnModelFor(undefined, free), 'gpt-6-luna')
})

test('an available pick is never replaced', () => {
  assert.equal(codexSpawnModelFor('gpt-5.6-luna', free), 'gpt-5.6-luna')
  assert.equal(codexSpawnModelFor('gpt-6.3-astra', paid), 'gpt-6.3-astra')
})

test('a catalog without a marked default still yields an advertised model', () => {
  const unmarked = (list) => list.map(({ value }) => ({ value }))
  assert.equal(codexSpawnModelFor('gpt-5.6-sol', unmarked(paid)), 'gpt-6.1-terra')
  assert.equal(codexSpawnModelFor('gpt-5.6-sol', unmarked(free)), 'gpt-6-luna')
  assert.equal(codexSpawnModelFor('gpt-5.6-sol', []), undefined)
})

test('worker tiers follow renamed model families to their newest version', () => {
  const lane = (sliceType, catalog) => flowLaneModelFor({ sliceType, runtime: 'codex', catalog, env: {} })
  assert.equal(lane('scaffold', paid), 'gpt-6-luna')
  assert.equal(lane('review', paid), 'gpt-6.1-terra')
  assert.equal(lane('feature', ['gpt-6.1-terra', 'gpt-6.10-terra', 'gpt-6.2-terra']), 'gpt-6.10-terra')
  // Known names keep priority over the family search.
  assert.equal(lane('feature', ['gpt-6.1-terra', 'gpt-5.6-terra']), 'gpt-5.6-terra')
})
