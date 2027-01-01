// Source-shape contracts for personal terminals. They regex the readable bridge
// source, so the packed (minified) artifact suite skips them (SOURCE_SHAPE_TESTS).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const read = (name) => fs.readFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), 'utf8')

test('Claude session applies personal mode at every query boot and turn', () => {
  const source = read('claude-session.mjs')
  assert.match(source, /personalMode = null, personality = null \}\) \{/)
  assert.match(source, /const roomReminder = \([^)]*\) => \{\n\s+if \(personalNow\(\)\) return personalTurnReminder\(\{ personality: personalityNow\(\), booted: bootedPersonality \}\)/)
  assert.match(source, /const queryOpts = personalNow\(\) \? personalQueryOptions\(baseOpts, \{ withLogin: withUserClaudeLogin, personality: lanePersonality \}\) : baseOpts\n\s+q = query\(\{ prompt: input\.stream, options: \{ \.\.\.queryOpts,/)
})

test('bridge routes only ordinary, repo-less Claude lanes in personal rooms to the personal folder', () => {
  const bridge = read('bridge.mjs')
  assert.match(bridge, /const personalLaneNow = \(entry\) => !!entry && entry\.runtime === 'claude' && personalProfileToolsAvailable\(entry\)\n\s+&& !entry\.repoRoot && assistantRoomNow\(\)/)
  // The room's kind (code_sessions.kind) decides once known; the profile list is the fallback.
  assert.match(bridge, /const assistantRoomNow = \(\) => isAssistantRoom\(roomKindCache\.peek\(\), personalRoomCache\.peek\(room\)\.personal\)/)
  assert.match(bridge, /if \(!isAssistantRoom\(kind, state\?\.personal\)\) return null/)
  assert.match(bridge, /personalMode: runtime === 'claude' \? \(\) => personalLaneNow\(entry\) : null/)
  const prepare = bridge.slice(bridge.indexOf('prepareCwd: (!cwd && !flowSessionId && !flowTaskKey) ? () => {'))
  const personalAt = prepare.indexOf('personalLaneNow(entry)')
  const worktreeAt = prepare.indexOf('createManagedLaneWorktree(')
  assert.ok(personalAt > 0 && worktreeAt > personalAt, 'the personal folder is chosen before any worktree is cut')
  assert.match(prepare.slice(0, worktreeAt), /entry\.cwd = ensurePersonalFolder\(room\)/)
})

test('other runtimes get the personality only in Assistant rooms, on owner turns, and never when bound to a repository', () => {
  const bridge = read('bridge.mjs')
  const start = bridge.indexOf('function personalityNoteFor(s, payload) {')
  const body = bridge.slice(start, bridge.indexOf('\n}\n', start) + 3)
  const run = (over = {}) => {
    const env = { tools: true, personalLane: false, assistant: true, known: true, uid: 'me', stored: 'Be dry.', ...over }
    return new Function('personalProfileToolsAvailable', 'personalLaneNow', 'assistantRoomNow', 'personalRoomCache', 'room', 'myServeUid', 'personalityText', 'personalityBlock', `${body}; return personalityNoteFor`)(
      () => env.tools, () => env.personalLane, () => env.assistant,
      { peek: () => ({ known: env.known }), personality: () => env.stored }, 'ROOM', env.uid,
      (v) => v || 'DEFAULT', (v, { changed }) => `${changed ? 'updated' : 'first'}:${v}`)
  }
  const lane = {}
  assert.equal(run()(lane, { authorId: 'me' }), 'first:Be dry.')
  assert.equal(run()(lane, { authorId: 'me' }), null, 'sent once per context')
  assert.equal(run({ stored: 'Be loud.' })(lane, { authorId: 'me' }), 'updated:Be loud.')
  assert.equal(run({ assistant: false })({}, { authorId: 'me' }), null)
  assert.equal(run({ personalLane: true })({}, { authorId: 'me' }), null)
  assert.equal(run({ tools: false })({}, { authorId: 'me' }), null)
  assert.equal(run({ known: false })({}, { authorId: 'me' }), null)
  assert.equal(run()({ repoRoot: '/x' }, { authorId: 'me' }), null)
  assert.equal(run()({}, { authorId: 'guest' }), null)
})

test('the assistant folder move runs once at start, right after the room is known', () => {
  const bridge = read('bridge.mjs')
  const roomAt = bridge.indexOf("const room = (argv[0] || '').toUpperCase().trim()")
  const moveAt = bridge.indexOf('migrateLegacyPersonalFolder(room)')
  assert.ok(roomAt > 0 && moveAt > roomAt && moveAt - roomAt < 600, 'migration follows the room definition')
})
