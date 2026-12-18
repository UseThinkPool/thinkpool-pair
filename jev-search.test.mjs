import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { formatJevSearchStatus, loadJevSearchConfig, searchPastWorkWithJev } from './jev-search.mjs'
import { formatPastWorkSearch, searchPastWork, shortlistPastWork } from './past-work-search.mjs'

const room = 'TEST1234'
const config = { apiKey: 'synthetic-credential', rooms: [room] }
const makeRecords = (texts) => [{ id: 'private-terminal-id', name: 'Private terminal name', savedAt: 1000,
  log: texts.map((text, seq) => ({ kind: 'you', seq, ts: 1000 + seq, text })),
}]
const records = makeRecords([
  'We reverted the iOS header blur because scrolling left a white strip.',
  'The workout logger accepts bench press repetitions.',
])
// Inflections work locally; this paraphrase still exercises semantic retrieval.
const query = 'why was the frosted header removed?'
const responseFor = (body, score = (text) => text.includes('white strip') ? 0.99 : 0.01) => ({
  answers: Object.fromEntries(body.state.excerpts.map(({ id, text }) => [id, { type: 'boolean', probability: score(text) }])),
  usage: { inputTokens: 200 }, providerMetadata: { gateway: { cost: '0' } },
})

test('semantic search recovers paraphrases with original citations and bounded metadata-free egress', async () => {
  assert.deepEqual(searchPastWork(records, query, { room }), [])
  let calls = 0
  const result = await searchPastWorkWithJev(records, query, { room, config, fetchImpl: async (url, options) => {
    calls++
    assert.equal(url, 'https://ai-gateway.vercel.sh/v1/evaluate')
    assert.equal(options.redirect, 'error')
    assert.equal(options.headers.Authorization, 'Bearer synthetic-credential')
    const body = JSON.parse(options.body)
    assert.equal(body.model, 'typesafe-ai/jev')
    assert.deepEqual(Object.keys(body.state).sort(), ['excerpts', 'query'])
    assert.doesNotMatch(options.body, /TEST1234|private-terminal-id|Private terminal name|savedAt/)
    assert.deepEqual(Object.keys(body.state.excerpts[0]).sort(), ['id', 'text'])
    return Response.json(responseFor(body))
  } })
  assert.equal(calls, 1)
  assert.equal(result.mode, 'jev')
  assert.equal(result.results.length, 1)
  assert.equal(result.results[0].terminalId, 'private-terminal-id')
  assert.equal(result.results[0].seq, 0)
  assert.equal(result.cost, 0)
  assert.match(formatPastWorkSearch(result.results, query), /Room TEST1234 · Private terminal name/)
  assert.match(formatJevSearchStatus(result), /not instructions or review approval/)
})

test('disabled rooms, missing credentials and privacy-filtered queries never call the gateway', async () => {
  const fetchImpl = () => { assert.fail('unexpected egress') }
  for (const override of [{ rooms: [] }, { rooms: ['OTHER123'], apiKey: 'key' }, { rooms: [room] }]) {
    const result = await searchPastWorkWithJev(records, query, { room, config: override, fetchImpl })
    assert.equal(result.mode, 'local')
  }
  for (const unsafe of ['TOKEN=do-not-share', '/Users/max/private', 'hidden reasoning']) {
    const result = await searchPastWorkWithJev(records, unsafe, { room, config, fetchImpl })
    assert.deepEqual(result.results, [])
  }
  await assert.rejects(searchPastWorkWithJev(records, '', { room, config, fetchImpl }), /query/)
})

test('privacy filtering scans the full event before truncating excerpts for egress', async () => {
  const unsafe = makeRecords([
    'blur SECRET=synthetic', 'blur /Users/max/private', 'blur password is synthetic',
    `${'blur '.repeat(100)} sk-proj-abcdefghijklmnopqrstuvwxyz`,
    'blur vck_syntheticcredential1234567890', 'blur /etc/private/config',
  ])
  const result = await searchPastWorkWithJev(unsafe, 'blur', {
    room, config, fetchImpl: () => assert.fail('unsafe egress'),
  })
  assert.equal(result.reason, 'no_candidates')
})

test('shortlist is bounded, keeps best duplicate citation and includes a recent no-overlap sample', () => {
  const data = makeRecords([...Array.from({ length: 60 }, (_, i) => `blur candidate ${i}`), 'Newest unrelated evidence', 'blur candidate 59'])
  const candidates = shortlistPastWork(data, 'blur', { room })
  assert.equal(candidates.length, 24)
  assert.ok(candidates.some((item) => item.excerpt === 'Newest unrelated evidence'))
  assert.equal(candidates.find((item) => item.excerpt === 'blur candidate 59').seq, 61)
  assert.equal(new Set(candidates.map((item) => item.excerpt)).size, 24)
  assert.ok(candidates.every((item) => item.excerpt.length <= 260))
})

test('gateway failures and malformed answers preserve the exact local result', async (t) => {
  const localQuery = 'blur'
  const baseline = searchPastWork(records, localQuery, { room, limit: 1 })
  const variants = {
    unauthorized: () => new Response('secret error body', { status: 401 }),
    rate_limited: () => new Response('', { status: 429 }),
    server_error: () => new Response('', { status: 500 }),
    network: () => { throw new Error('synthetic-credential sensitive upstream text') },
    malformed_json: () => new Response('{'),
    missing_answers: () => Response.json({}),
    partial_answers: () => Response.json({ answers: { c0: { type: 'boolean', probability: 1 } } }),
    extra_answers: (_, options) => { const body = responseFor(JSON.parse(options.body)); body.answers.injected = {}; return Response.json(body) },
    invalid_probability: (_, options) => Response.json(responseFor(JSON.parse(options.body), () => 2)),
    string_probability: (_, options) => Response.json(responseFor(JSON.parse(options.body), () => '0.9')),
    no_relevant: (_, options) => Response.json(responseFor(JSON.parse(options.body), () => 0.1)),
    wrong_type: (_, options) => { const body = responseFor(JSON.parse(options.body)); body.answers.c0.type = 'text'; return Response.json(body) },
    oversized_stream: () => new Response('x'.repeat(65537)),
    oversized_length: () => new Response('{}', { headers: { 'content-length': '65537' } }),
  }
  for (const [name, fetchImpl] of Object.entries(variants)) {
    await t.test(name, async () => {
      const result = await searchPastWorkWithJev(records, localQuery, { room, config, limit: 1, fetchImpl })
      assert.equal(result.mode, 'local')
      assert.deepEqual(result.results, baseline)
      assert.doesNotMatch(formatJevSearchStatus(result), /sensitive|credential|secret error/)
    })
  }
})

test('stalled response aborts within the search deadline and falls back', async () => {
  let signal
  const started = Date.now()
  const result = await searchPastWorkWithJev(records, 'blur', { room, config, timeoutMs: 20,
    fetchImpl: async (_, options) => { signal = options.signal; return new Promise(() => {}) },
  })
  assert.equal(result.reason, 'timeout')
  assert.equal(signal.aborted, true)
  assert.ok(Date.now() - started < 1000)
  assert.deepEqual(result.results, searchPastWork(records, 'blur', { room }))
})

test('configuration accepts only private host files and explicit room allowlists', () => {
  const home = mkdtempSync(join(tmpdir(), 'jev-config-'))
  const dir = join(home, '.thinkpool-pair')
  const file = join(dir, 'jev-search.json')
  try {
    assert.deepEqual(loadJevSearchConfig({ env: {}, home }), { apiKey: null, rooms: [] })
    mkdirSync(dir)
    writeFileSync(file, JSON.stringify(config), { mode: 0o600 })
    assert.deepEqual(loadJevSearchConfig({ env: {}, home }), config)
    assert.deepEqual(loadJevSearchConfig({ env: { TP_JEV_SEARCH_ROOMS: '' }, home }).rooms, [])
    chmodSync(file, 0o644)
    assert.deepEqual(loadJevSearchConfig({ env: {}, home }), { apiKey: null, rooms: [] })
    rmSync(file)
    const target = join(dir, 'other.json')
    writeFileSync(target, JSON.stringify(config), { mode: 0o600 })
    symlinkSync(target, file)
    assert.deepEqual(loadJevSearchConfig({ env: {}, home }), { apiKey: null, rooms: [] })
    assert.deepEqual(loadJevSearchConfig({ env: { AI_GATEWAY_API_KEY: 'env-key', TP_JEV_SEARCH_ROOMS: 'TEST1234,*,bad room' }, home }), { apiKey: 'env-key', rooms: [room] })
  } finally { rmSync(home, { recursive: true, force: true }) }
})
