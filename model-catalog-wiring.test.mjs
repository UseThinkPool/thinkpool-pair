import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// bridge.mjs executes on import. Pin the provider guard at the room-catalog write site.
const source = readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')

test('only the built-in Anthropic lane can publish the room Claude catalog', () => {
  assert.match(source, /if \(onBuiltin && evt\.kind === 'models'[^\n]+roomModels = evt\.models/)
  assert.doesNotMatch(source, /if \(evt\.kind === 'models'[^\n]+roomModels = evt\.models/)
})

test('Hermes model switches persist only after ACP acknowledgement', () => {
  assert.match(source, /if \(evt\.kind === 'model-switch'\) persist\(\)/)
  assert.match(source, /if \(s\.runtime === 'hermes' \|\| s\.runtime === 'antigravity'\) \{[\s\S]*?pendingModelSwitch[\s\S]*?kind: 'model-switch', status: 'pending'[\s\S]*?return\n\s*\}/)
  assert.match(source, /const request = entry\.pendingModelSwitch\n\s*entry\.pendingModelSwitch = null/)
})

test('Hermes session catalogs survive restart and drive pre-turn warmup only when absent', () => {
  assert.match(source, /models: entry\.runtime === 'hermes' \|\| entry\.runtime === 'antigravity' \? \(entry\.models \|\| \[\]\) : undefined/)
  assert.match(source, /model: rec\.model \|\| undefined, models: rec\.models/)
  assert.match(source, /hostHermesModels = loadHermesModelCache\(\)/)
  assert.match(source, /Array\.isArray\(models\) && models\.length \? models : hostHermesModels/)
  assert.match(source, /entry\.models = saveHermesModelCache\(evt\.models\); hostHermesModels = entry\.models/)
  // Antigravity keeps its own host cache and never feeds the room's Claude catalog.
  assert.match(source, /entry\.models = saveHermesModelCache\(evt\.models, 'antigravity'\); hostAntigravityModels = entry\.models/)
  assert.match(source, /const onBuiltin = !ownCatalog && \(!entry\.provider/)
  assert.match(source, /lazy: shouldDeferStructuredRuntime\(\{ runtime, defer, cwd, flowSessionId, flowTaskKey, models: entry\.models \}\)/)
})

test('Codex Fast mode is a bridge control whose confirmed tier survives restart', () => {
  assert.match(source, /const fastCommand = text\.match\(\/\^\\\/fast/)
  assert.match(source, /s\.session\?\.setServiceTier\?\.\(nextTier\)/)
  assert.match(source, /serviceTier: entry\.serviceTier/)
  assert.match(source, /serviceTier: rec\.serviceTier/)
})

test('Codex model controls reject ids outside the lane account catalog before mutating state', () => {
  assert.match(source, /s\.runtime === 'codex' && !modelCatalogValues\(s\.models\)\.has\(mm\[1\]\)/)
  assert.match(source, /not available for this Codex account/)
})
