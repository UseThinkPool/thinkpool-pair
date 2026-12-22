import assert from 'node:assert/strict'
import { modelPriceKeys, rateFromCatalog } from './model-prices.mjs'

assert.deepEqual(modelPriceKeys('nous:openai/gpt-5.6-luna[1m]'), ['nous:openai/gpt-5.6-luna[1m]', 'nous:openai/gpt-5.6-luna', 'openai/gpt-5.6-luna', 'gpt-5.6-luna'])
assert.deepEqual(rateFromCatalog('nous:openai/gpt-5.6-luna[1m]', { 'gpt-5.6-luna': { input_cost_per_token: 0.000001, output_cost_per_token: 0.000006, cache_read_input_token_cost: 0.0000001 } }), { input: 1, output: 6, cached: 0.1 })
assert.deepEqual(rateFromCatalog('gpt-5.6-terra', {}), { input: 2.5, cached: 0.25, output: 15 })
assert.deepEqual(rateFromCatalog('claude-opus-4-8[1m]', {}), { input: 5, cached: 0.5, output: 25 })
assert.deepEqual(rateFromCatalog('claude-opus-5-6[1m]', {}), { input: 4, cached: 0.2, output: 20 })
assert.deepEqual(rateFromCatalog('claude-sonnet-5-6', {}), { input: 2, cached: 0.1, output: 10 })
assert.deepEqual(rateFromCatalog('claude-fable-5-2', {}), { input: 8, cached: 0.2, output: 40 })
assert.deepEqual(rateFromCatalog('claude-haiku-5-5', {}), { input: 0.1, cached: 0.01, output: 0.5 })
assert.equal(rateFromCatalog('private-contract-model', {}), null)
console.log('✓ model-prices: provider prefixes, public catalog, fallback, and unknown models are handled honestly')
