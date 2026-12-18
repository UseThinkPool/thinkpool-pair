import assert from 'node:assert/strict'
import test from 'node:test'
import { formatPastWorkSearch, searchPastWork, shortlistPastWork } from './past-work-search.mjs'

const records = [{
  id: 'terminal-a',
  name: 'Provider checkpoint fix',
  savedAt: Date.parse('2026-07-20T10:00:00Z'),
  log: [
    { kind: 'assistant', seq: 12, ts: Date.parse('2026-07-20T09:58:00Z'), blocks: [{ type: 'text', text: 'The duplicate checkpoint came from replaying the provider handoff twice.' }] },
    { kind: 'assistant', seq: 13, ts: Date.parse('2026-07-20T09:59:00Z'), blocks: [{ type: 'tool_use', id: 'check', name: 'Bash', input: { command: 'node --test bridge/provider-checkpoint.test.mjs' } }] },
    { kind: 'tool_result', seq: 14, ts: Date.parse('2026-07-20T09:59:03Z'), toolUseId: 'check', content: [{ type: 'text', text: '3 tests passed' }] },
    { kind: 'assistant', seq: 15, ts: Date.parse('2026-07-20T10:00:00Z'), blocks: [{ type: 'text', text: 'Token sk-proj-abcdefghijklmnopqrstuvwxyz and /Users/max/private must never surface.' }] },
    { kind: 'assistant', seq: 16, ts: Date.parse('2026-07-20T10:00:01Z'), blocks: [{ type: 'tool_use', id: 'unsafe', name: 'Bash', input: { command: 'TOKEN=do-not-share npm test -- provider checkpoint' } }] },
  ],
}]

test('past-work search returns ranked bounded excerpts with stable room citations', () => {
  const results = searchPastWork(records, 'provider checkpoint', { room: 'ABC123', limit: 4 })
  assert.equal(results.length, 2)
  assert.equal(results[0].terminal, 'Provider checkpoint fix')
  assert.equal(results[0].room, 'ABC123')
  assert.equal(results[0].seq, 12)
  assert.match(results[0].excerpt, /duplicate checkpoint/)
  assert.match(formatPastWorkSearch(results, 'provider checkpoint'), /Room ABC123 · Provider checkpoint fix · 2026-07-20 · event 12/)
})

test('past-work search exposes commands and results but redacts secrets and host paths', () => {
  const command = searchPastWork(records, 'provider-checkpoint.test', { room: 'ABC123' })
  assert.equal(command.length, 1)
  assert.match(command[0].excerpt, /node --test bridge\/provider-checkpoint\.test\.mjs/)
  const secret = searchPastWork(records, 'sk-proj', { room: 'ABC123' })
  assert.deepEqual(secret, [])
  const hostPath = searchPastWork(records, '/Users/max', { room: 'ABC123' })
  assert.deepEqual(hostPath, [])
  const genericSecret = searchPastWork(records, 'do-not-share', { room: 'ABC123' })
  assert.deepEqual(genericSecret, [])
  assert.doesNotMatch(formatPastWorkSearch(genericSecret, 'TOKEN=do-not-share'), /do-not-share/)
})

test('empty and over-broad queries fail closed', () => {
  assert.throws(() => searchPastWork(records, '', { room: 'ABC123' }), /query/i)
  assert.throws(() => searchPastWork(records, 'a', { room: 'ABC123' }), /query/i)
})

test('natural questions retrieve inflected evidence without matching arbitrary substrings', () => {
  const data = [{ id: 'history', log: [
    { kind: 'you', seq: 1, text: 'We reverted the header blur after scrolling left a white strip.' },
    { kind: 'you', seq: 2, text: 'A blurb about the header was copied to the meeting notes.' },
  ] }]
  assert.equal(searchPastWork(data, 'Why did we revert the blur?')[0]?.seq, 1)
  assert.deepEqual(searchPastWork(data, 'blur').map((item) => item.seq), [1])
  assert.deepEqual(searchPastWork(data, 'why did we'), [])
  assert.deepEqual(searchPastWork(data, 'quasar database checksum'), [])
})

test('repeated questions cannot crowd an older answer out of the bounded shortlist', () => {
  const data = [{ id: 'history', log: [
    { kind: 'you', seq: 0, ts: 1, text: 'The ancient ziggurat failure came from a malformed shader.' },
    ...Array.from({ length: 40 }, (_, index) => ({ kind: 'you', seq: index + 1, ts: index + 2,
      text: `What caused the ancient ziggurat failure? This is a repeated unanswered question, not a finding. Note ${index}.` })),
  ] }]
  const results = shortlistPastWork(data, 'What caused the ancient ziggurat failure?')
  assert.ok(results.length <= 24)
  assert.ok(results.some((item) => item.seq === 0))
})

test('version and filename queries retain their exact identifier constraints', () => {
  const data = [{ id: 'history', log: [
    { kind: 'you', seq: 1, text: 'Release 0.7.454 package check failed because a module was missing.' },
    { kind: 'you', seq: 2, text: 'Release 0.7.451 package check passed.' },
    { kind: 'you', seq: 3, text: 'Release 0.7.454 package planning has no check result yet.' },
  ] }]
  const results = searchPastWork(data, 'Did release 0.7.454 pass its package check?')
  assert.ok(results.some((item) => item.seq === 1))
  assert.ok(results.every((item) => item.excerpt.includes('0.7.454')))
  assert.equal(searchPastWork(records, 'provider-checkpoint.test')[0]?.seq, 13)
})

test('language identifiers retain punctuation and do not cross-match', () => {
  const data = [{ id: 'history', log: [
    { kind: 'you', seq: 1, text: 'The C++ compiler failed during linking.' },
    { kind: 'you', seq: 2, text: 'The C# compiler passed.' },
  ] }]
  assert.deepEqual(searchPastWork(data, 'C++').map((item) => item.seq), [1])
  assert.deepEqual(searchPastWork(data, 'C#').map((item) => item.seq), [2])
  assert.deepEqual(searchPastWork(data, 'C++ compiler').map((item) => item.seq), [1])
})
