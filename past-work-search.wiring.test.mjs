import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const bridge = readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))

test('ordinary lanes receive one bounded room-only past-work search tool', () => {
  assert.match(bridge, /'search_past_work'/)
  assert.match(bridge, /loadArchived\(room, 40\)/)
  assert.match(bridge, /await searchPastWorkWithJev\(\[\.\.\.records\.values\(\)\], args\?\.query \|\| '', \{ room, limit: args\?\.limit \}\)/)
  assert.match(bridge, /pastWorkSearchCount \|\| 0\) >= 3/)
  assert.match(bridge, /\.\.\.\(!entry\.flowRole \? \[tool\(/)
})

test('published bridge package carries both new privacy boundaries', () => {
  assert.ok(pkg.files.includes('scope-evidence.mjs'))
  assert.ok(pkg.files.includes('past-work-search.mjs'))
  assert.ok(pkg.files.includes('jev-search.mjs'))
})
