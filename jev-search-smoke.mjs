#!/usr/bin/env node
// Explicit live probe. Uses synthetic data only; ordinary tests never call Vercel.
import assert from 'node:assert/strict'
import { loadJevSearchConfig, searchPastWorkWithJev } from './jev-search.mjs'
import { searchPastWork } from './past-work-search.mjs'

const room = process.argv[2]
const config = loadJevSearchConfig()
if (!room || !config.rooms.includes(room) || !config.apiKey) {
  console.error('Supply an explicitly enabled room with a configured Vercel gateway key.')
  process.exit(1)
}
const cases = [
  { name: 'rollback cause', query: 'why did we revert the blur?', evidence: 'We reverted the iOS header blur because scrolling left a white strip.' },
  { name: 'duplicate cause', query: 'what caused the repeated save?', evidence: 'The duplicate checkpoint came from replaying the provider handoff twice.' },
  { name: 'failed attempt', query: 'what did we try before solving the disconnect?', evidence: 'Increasing the websocket timeout failed. Reusing the authenticated connection fixed the disconnect.' },
  { name: 'maximum batch', query: 'why did the deployment get blocked?', evidence: 'The release was stopped because the packaged module was absent.', noise: 23 },
]
for (const scenario of cases) {
  const records = [{ id: 'synthetic', name: 'Synthetic Jev probe', log: [
    { kind: 'you', seq: 0, ts: 1, text: scenario.evidence },
    ...Array.from({ length: scenario.noise || 4 }, (_, index) => ({ kind: 'you', seq: index + 1, ts: 2 + index,
      text: (`Workout entry ${index + 1}: bench press completed with ten repetitions. `).repeat(4) })),
  ] }]
  const localHits = searchPastWork(records, scenario.query, { room }).length
  const result = await searchPastWorkWithJev(records, scenario.query, { room, config, limit: 1 })
  const pass = result.mode === 'jev' && result.results[0]?.seq === 0
  console.log(JSON.stringify({ scenario: scenario.name, pass, localHits, mode: result.mode, reason: result.reason,
    elapsedMs: result.elapsedMs, inputTokens: result.inputTokens, costUSD: result.cost }))
  assert.ok(pass, `Live Jev probe failed: ${scenario.name}`)
}
