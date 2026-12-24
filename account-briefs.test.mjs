import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createBriefTurnAccess,
  listAccountBriefs,
  readAccountBrief,
  searchAccountBriefs,
  verifyBriefTurnAccess,
} from './account-briefs.mjs'

const briefs = [
  { id: 'brief-1', title: 'Onboarding', cleanNote: 'Simplify the invite flow.', transcript: 'Raw invite idea', actions: [], openQuestions: [], status: 'ready', source: 'web', pinnedAt: '2026-08-01T12:00:00Z', archivedAt: null, updatedAt: '2026-08-01T12:00:00Z' },
  { id: 'brief-2', title: 'Pricing', cleanNote: 'Archived pricing thought.', transcript: 'Raw pricing idea', actions: [], openQuestions: [], status: 'ready', source: 'ios_shortcut', pinnedAt: null, archivedAt: '2026-08-01T13:00:00Z', updatedAt: '2026-08-01T13:00:00Z' },
]

const options = {
  webBase: 'https://thinkpool.io',
  token: 'account-token',
  fetchImpl: async (url, init) => {
    assert.equal(url, 'https://thinkpool.io/api/briefs')
    assert.equal(init.headers.Authorization, 'Bearer account-token')
    return { ok: true, json: async () => ({ briefs }) }
  },
}

test('account Brief listing and search are bounded read-only context', async () => {
  assert.deepEqual((await listAccountBriefs(options, { view: 'pinned' })).map((brief) => brief.id), ['brief-1'])
  assert.deepEqual((await listAccountBriefs(options, { view: 'archived' })).map((brief) => brief.id), ['brief-2'])
  assert.deepEqual((await searchAccountBriefs(options, { query: 'invite' })).map((brief) => brief.id), ['brief-1'])
})

test('exact account Brief read includes transcript and never requires a room id', async () => {
  const brief = await readAccountBrief(options, { id: 'brief-2' })
  assert.equal(brief.transcript, 'Raw pricing idea')
  assert.equal(brief.source, 'ios_shortcut')
  assert.equal(await readAccountBrief(options, { id: 'missing' }), null)
})

const ownerId = '11111111-1111-4111-8111-111111111111'
const partnerId = '22222222-2222-4222-8222-222222222222'

function durableTurnFetch({ authorId = ownerId, term = 'terminal-1', cid = 'turn-1', rows = true } = {}) {
  return async (url, init) => {
    const parsed = new URL(url)
    assert.equal(parsed.origin, 'https://supabase.example')
    assert.equal(parsed.pathname, '/rest/v1/code_messages')
    assert.equal(parsed.searchParams.get('select'), 'author_id,payload')
    assert.equal(parsed.searchParams.get('session_code'), 'eq.ROOM1234')
    assert.equal(parsed.searchParams.get('id'), `eq.${cid}`)
    assert.equal(init.headers.apikey, 'anon-key')
    assert.equal(init.headers.Authorization, 'Bearer account-token')
    return {
      ok: true,
      json: async () => rows ? [{
        author_id: authorId,
        payload: { __struct: true, kind: 'you', cid, term, text: 'Check my profile' },
      }] : [],
    }
  }
}

test('Brief access allows only the verified owner-authored current turn', async () => {
  const access = createBriefTurnAccess({
    cid: 'turn-1',
    claimedAuthorId: ownerId,
    terminalId: 'terminal-1',
    turnRev: 7,
  })
  const verdict = await verifyBriefTurnAccess({
    access,
    currentTurnRev: 7,
    ownerUserId: ownerId,
    roomCode: 'ROOM1234',
    supabaseUrl: 'https://supabase.example',
    anonKey: 'anon-key',
    token: 'account-token',
    fetchImpl: durableTurnFetch(),
    retryDelays: [0],
  })
  assert.deepEqual(verdict, { ok: true, code: 'owner_authored', text: 'Check my profile' })
})

test('Brief access denies a partner claim without reading the durable row', async () => {
  let fetched = false
  const verdict = await verifyBriefTurnAccess({
    access: createBriefTurnAccess({ cid: 'turn-2', claimedAuthorId: partnerId, terminalId: 'terminal-1', turnRev: 8 }),
    currentTurnRev: 8,
    ownerUserId: ownerId,
    roomCode: 'ROOM1234',
    supabaseUrl: 'https://supabase.example',
    anonKey: 'anon-key',
    token: 'account-token',
    fetchImpl: async () => { fetched = true; throw new Error('must not fetch') },
    retryDelays: [0],
  })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.code, 'not_owner')
  assert.equal(fetched, false)
})

test('Brief access rejects forged owner claims and stale turn grants', async () => {
  const access = createBriefTurnAccess({ cid: 'turn-3', claimedAuthorId: ownerId, terminalId: 'terminal-1', turnRev: 9 })
  const forged = await verifyBriefTurnAccess({
    access,
    currentTurnRev: 9,
    ownerUserId: ownerId,
    roomCode: 'ROOM1234',
    supabaseUrl: 'https://supabase.example',
    anonKey: 'anon-key',
    token: 'account-token',
    fetchImpl: durableTurnFetch({ authorId: partnerId, cid: 'turn-3' }),
    retryDelays: [0],
  })
  assert.equal(forged.ok, false)
  assert.equal(forged.code, 'author_mismatch')

  const stale = await verifyBriefTurnAccess({
    access,
    currentTurnRev: 10,
    ownerUserId: ownerId,
    roomCode: 'ROOM1234',
    supabaseUrl: 'https://supabase.example',
    anonKey: 'anon-key',
    token: 'account-token',
    fetchImpl: async () => { throw new Error('must not fetch') },
    retryDelays: [0],
  })
  assert.equal(stale.ok, false)
  assert.equal(stale.code, 'stale_turn')
})

test('Brief access fails closed when durable authorship is unavailable', async () => {
  const verdict = await verifyBriefTurnAccess({
    access: createBriefTurnAccess({ cid: 'turn-4', claimedAuthorId: ownerId, terminalId: 'terminal-1', turnRev: 11 }),
    currentTurnRev: 11,
    ownerUserId: ownerId,
    roomCode: 'ROOM1234',
    supabaseUrl: 'https://supabase.example',
    anonKey: 'anon-key',
    token: 'account-token',
    fetchImpl: durableTurnFetch({ cid: 'turn-4', rows: false }),
    retryDelays: [0],
  })
  assert.equal(verdict.ok, false)
  assert.equal(verdict.code, 'unverified_author')
})
