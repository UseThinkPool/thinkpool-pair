import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PROFILE_DURABILITY_RULE,
  PROFILE_MAX_CHARS,
  PROFILE_SECTION_EXAMPLES,
  PROFILE_TEMPLATE,
  applyProfileEdit,
  createPersonalRoomCache,
  editAccountProfile,
  fetchAccountProfile,
  parseProfile,
  personalRoomHint,
  profileOpenInRoom,
  serializeProfile,
} from './personal-profile.mjs'
import { appendCurrentPersonRequest } from './recap.mjs'

test('template round-trips through parse and serialize unchanged', () => {
  assert.equal(serializeProfile(parseProfile(PROFILE_TEMPLATE)), PROFILE_TEMPLATE)
})

test('add appends one bullet to the named section, case-insensitively', () => {
  const first = applyProfileEdit(PROFILE_TEMPLATE, { op: 'add', section: 'basics', text: 'Height: 196 cm' })
  assert.equal(first.ok, true)
  const second = applyProfileEdit(first.body, { op: 'add', section: '## Basics', text: 'Weight: 89 kg (2026-12-11)' })
  assert.match(second.body, /## Basics\n\n- Height: 196 cm\n- Weight: 89 kg \(2026-12-11\)\n\n## Health/)
  assert.equal(second.summary, 'Basics: Weight: 89 kg (2026-12-11)')
})

test('add skips an exact duplicate and creates a missing section', () => {
  const once = applyProfileEdit(PROFILE_TEMPLATE, { op: 'add', section: 'Basics', text: 'Height: 196 cm' })
  const dup = applyProfileEdit(once.body, { op: 'add', section: 'Basics', text: '  height: 196   cm ' })
  assert.equal(dup.unchanged, true)
  const created = applyProfileEdit(once.body, { op: 'add', section: 'Training', text: 'Lifts 3x a week' })
  assert.match(created.body, /## Training\n\n- Lifts 3x a week\n$/)
})

test('replace and remove need one unique match', () => {
  let body = PROFILE_TEMPLATE
  for (const text of ['Weight: 89 kg', 'Weight goal: 85 kg']) body = applyProfileEdit(body, { op: 'add', section: 'Basics', text }).body
  const ambiguous = applyProfileEdit(body, { op: 'replace', section: 'Basics', match: 'weight', text: 'x' })
  assert.equal(ambiguous.code, 'item_ambiguous')
  const replaced = applyProfileEdit(body, { op: 'replace', section: 'Basics', match: 'weight: 89', text: 'Weight: 88 kg (2027-01-02)' })
  assert.equal(replaced.ok, true)
  assert.match(replaced.body, /- Weight: 88 kg \(2027-01-02\)\n- Weight goal: 85 kg/)
  const removed = applyProfileEdit(replaced.body, { op: 'remove', section: 'Basics', match: 'goal' })
  assert.doesNotMatch(removed.body, /goal/)
  assert.deepEqual(removed.change, { op: 'remove', section: 'Basics', text: 'Weight goal: 85 kg' })
  assert.equal(applyProfileEdit(removed.body, { op: 'remove', section: 'Nope', match: 'x' }).code, 'section_not_found')
  assert.equal(applyProfileEdit(removed.body, { op: 'remove', section: 'Basics', match: 'zzz' }).code, 'item_not_found')
})

test('free text and non-bullet lines survive item edits', () => {
  const body = '# About me\n\nIntro paragraph.\n\n## Basics\n\nSome prose here.\n- Height: 196 cm\n'
  const next = applyProfileEdit(body, { op: 'add', section: 'Basics', text: 'Weight: 89 kg' })
  assert.match(next.body, /Intro paragraph\./)
  assert.match(next.body, /Some prose here\.\n- Height: 196 cm\n- Weight: 89 kg/)
})

test('edits that would overflow the cap are refused', () => {
  const big = `${PROFILE_TEMPLATE}${'x'.repeat(PROFILE_MAX_CHARS - PROFILE_TEMPLATE.length - 5)}`
  const result = applyProfileEdit(big, { op: 'add', section: 'Basics', text: 'one more fact' })
  assert.equal(result.code, 'profile_full')
})

test('invalid ops and missing fields are refused', () => {
  assert.equal(applyProfileEdit(PROFILE_TEMPLATE, { op: 'overwrite', section: 'Basics', text: 'x' }).code, 'invalid_op')
  assert.equal(applyProfileEdit(PROFILE_TEMPLATE, { op: 'add', section: 'Basics' }).code, 'invalid_text')
  assert.equal(applyProfileEdit(PROFILE_TEMPLATE, { op: 'replace', section: 'Basics', text: 'x' }).code, 'invalid_match')
})

test('hint carries both save paths, the durability rule, and the dating example', () => {
  const hint = personalRoomHint({ revision: 3 })
  assert.match(hint, /read_profile/)
  assert.match(hint, /update_profile/)
  assert.match(hint, /propose_profile/)
  assert.match(hint, /Remember this\?/)
  assert.match(hint, /2026-12-11/)
  assert.match(hint, /six months/)
  assert.doesNotMatch(hint, /ongoing threads/i)
  assert.match(personalRoomHint({ revision: 4, changed: true }), /revision 4/)
})

test('template drops the Ongoing junk drawer and shares one durability rule', () => {
  const doc = parseProfile(PROFILE_TEMPLATE)
  assert.deepEqual(doc.sections.map((section) => section.title), ['Basics', 'Health', 'Goals', 'Preferences'])
  assert.match(PROFILE_DURABILITY_RULE, /six months/)
  assert.match(PROFILE_DURABILITY_RULE, /Never save or propose plans, purchases, gifts, trips, prices/)
  assert.match(PROFILE_DURABILITY_RULE, /explicit owner request still wins/)
  assert.match(PROFILE_SECTION_EXAMPLES, /Basics, Health, Goals, Preferences/)
})

test('account client sends the bearer token and surfaces API errors', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    if (init?.method === 'POST') return { ok: false, status: 400, json: async () => ({ error: 'No section named "X"', code: 'section_not_found' }) }
    return { ok: true, status: 200, json: async () => ({ profile: { revision: 2 } }) }
  }
  const options = { webBase: 'https://thinkpool.io/', token: 't0k', fetchImpl }
  assert.deepEqual(await fetchAccountProfile(options), { profile: { revision: 2 } })
  assert.equal(calls[0].url, 'https://thinkpool.io/api/profile')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer t0k')
  await assert.rejects(editAccountProfile(options, { op: 'remove', section: 'X', match: 'y' }), (error) => error.code === 'section_not_found')
  assert.equal(JSON.parse(calls[1].init.body).source, 'agent')
  await assert.rejects(fetchAccountProfile({ webBase: '', token: '' }), /not configured/)
})

test('room cache answers from one load within its TTL and fails closed', async () => {
  let loads = 0
  let clock = 0
  let fail = false
  const cache = createPersonalRoomCache({
    ttlMs: 1000,
    now: () => clock,
    load: async () => {
      loads += 1
      if (fail) throw new Error('offline')
      return { profile: { personalRooms: ['ROOM-1'], revision: 5 } }
    },
  })
  assert.deepEqual(await cache.get('ROOM-1'), { personal: true, revision: 5 })
  assert.deepEqual(await cache.get('ROOM-2'), { personal: false, revision: 5 })
  assert.equal(loads, 1)
  clock = 2000
  fail = true
  assert.deepEqual(await cache.get('ROOM-1'), { personal: true, revision: 5 }, 'last known value survives an outage')
  const cold = createPersonalRoomCache({ load: async () => { throw new Error('down') } })
  assert.deepEqual(await cold.get('ROOM-1'), { personal: false, revision: 0 })
  assert.equal(cache.personality(), null)
  cache.set({ profile: { personalRooms: [], revision: 6, personality: 'Be dry.' } })
  assert.equal(cache.personality(), 'Be dry.')
  assert.deepEqual(await cache.get('ROOM-1'), { personal: false, revision: 6 })
})

test('the carried-context filter keeps both hint forms', () => {
  for (const hint of [personalRoomHint({ revision: 1 }), personalRoomHint({ revision: 2, changed: true })]) {
    assert.ok(appendCurrentPersonRequest([hint], 'hello').startsWith(hint), 'hint was dropped as unsafe carried context')
  }
})

test('room cache peek reports unknown before the first load and never blocks', async () => {
  let resolveLoad
  const cache = createPersonalRoomCache({ load: () => new Promise((resolve) => { resolveLoad = resolve }) })
  assert.deepEqual(cache.peek('ROOM-1'), { known: false, personal: false, revision: 0 })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(typeof resolveLoad, 'function', 'peek started a background load')
  resolveLoad({ profile: { personalRooms: ['ROOM-1'], revision: 2 } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(cache.peek('ROOM-1'), { known: true, personal: true, revision: 2 })
  assert.equal(cache.peek('ROOM-2').personal, false)
})

test('coding rooms keep the profile closed unless the owner names it', () => {
  const open = (text, assistantRoom = false) => profileOpenInRoom({ assistantRoom, text })
  for (const text of ['Remember to always branch first', 'remember this', 'remember that I hate tabs', 'forget that', 'add a user profile page', 'the profile tab is broken', 'fix the memory leak', 'what do you know about me', '', undefined]) {
    assert.equal(open(text), false, `closed: ${text}`)
    assert.equal(open(text, true), true, `Assistant rooms stay open: ${text}`)
  }
  for (const text of ['save this to my profile', 'Check my personal profile for my height', 'add it to my memory', 'what is in my thinkpool profile?', 'delete that from my memories']) assert.equal(open(text), true, `open: ${text}`)
})
