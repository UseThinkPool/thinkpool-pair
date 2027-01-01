// Source-shape wiring guard for the Remember this? profile offer card. The
// behaviour itself lives in profile-offers.test.mjs; this file only proves
// bridge.mjs calls the behavior-tested helpers in the right places. The packed
// (minified) artifact suite skips it (SOURCE_SHAPE_TESTS).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const read = (name) => fs.readFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), 'utf8')
const bridge = read('bridge.mjs')
const crossTerminal = read('cross-terminal.mjs')

test('soft drains keep the same offer card; only a lane close withdraws it', () => {
  const drain = bridge.slice(bridge.indexOf('function drainPending(s, { keepProfileOffers = false } = {}) {'), bridge.indexOf('// Switching a terminal to bypassPermissions must RETROACTIVELY'))
  assert.match(drain, /const plan = planPendingDrain\(s\.pending, \{ keepProfileOffers \}\)/)
  assert.match(drain, /if \(plan\.drainedIds\.length\) cancelPendingDurablePermissions\(s, plan\.drainedIds, 'permission_aborted'\)/)
  assert.match(drain, /s\.pending\.delete\(pendingId\)/)
  assert.match(drain, /s\.permNotifier\?\.clearAll\(\{ keep: new Set\(plan\.keptIds\) \}\)/)
  // Turn end plans before draining and broadcasts deny only for drained cards.
  const settle = bridge.slice(bridge.indexOf('const turnDrain = planPendingDrain(entry.pending, { keepProfileOffers: true })'), bridge.indexOf('entry.learnTurnPending = false'))
  assert.match(settle, /const turnDrain = planPendingDrain\(entry\.pending, \{ keepProfileOffers: true \}\)\s+drainPending\(entry, \{ keepProfileOffers: true \}\)\s+for \(const pendingId of turnDrain\.drainedIds\) bcast\('code-perm'/)
  // Stop (both paths) and plan mode keep offers too; lane close uses the default.
  assert.equal((bridge.match(/drainPending\(s, \{ keepProfileOffers: true \}\)/g) || []).length, 3)
  assert.match(bridge, /mockupDeliveries\.clear\(id\)\s+drainPending\(s\)/)
  assert.match(bridge, /deleteSession\(room, id\)[\s\S]{0,400}reRaisePendingProfileOffers\(\)/)
})

test('offers are account-scoped, recovered on restart, and raised only after the turn settles', () => {
  const raiser = bridge.slice(bridge.indexOf('const raiseProfileOfferCard = (record) => {'), bridge.indexOf('entry.profileOfferUi = {'))
  assert.match(raiser, /if \(!record\?\.id \|\| !myServeUid \|\| String\(record\.ownerUid \|\| ''\) !== String\(myServeUid\)\) return false/)
  assert.match(raiser, /resolveProfileOffer\(\{[\s\S]{0,300}ownerUid: myServeUid[\s\S]{0,200}editProfile: \(edit\) => editAccountProfile\(profileAccount\(\), edit\)/)
  assert.match(bridge, /function reRaisePendingProfileOffers\(\) \{[\s\S]{0,300}profileOfferStore\.recoverOrphans\(\)[\s\S]{0,400}nextProfileOffersToRaise\(\{ pending: profileOfferStore\.pendingForRoom\(room, myServeUid\)/)
  // No duplicate cards while a live card exists.
  assert.match(raiser, /if \(liveProfileOfferIds\(\)\.has\(String\(record\.id\)\)\) return false/)
  // Card saves emit the durable saved box and never join direct-save notes.
  assert.match(bridge, /const emitProfileSaved = \(event\) => \{[\s\S]{0,200}pushLog\(entry, savedEvent\)[\s\S]{0,200}bcast\('code-event', \{ term: id, evt: savedEvent \}\)/)
  assert.match(raiser, /outcome\.action === 'saved'[\s\S]{0,500}emitProfileSaved\(outcome\.event\)/)
  assert.doesNotMatch(raiser, /profileSaves/)
})

test('direct saves show the same box once the turn settles, never a control line', () => {
  assert.match(bridge, /if \(payload\?\.unchanged\) return [\s\S]{0,400}entry\.profileSaves = \[\.\.\.\(entry\.profileSaves \|\| \[\]\), profileChangeFromEdit\(args, payload\)\]/)
  assert.match(bridge, /if \(entry\.profileSaves\?\.length\) emitProfileSaved\(profileSavedEvent\(entry\.profileSaves\.splice\(0\)\)\)/)
  assert.doesNotMatch(bridge, /Saved to profile/)
})

test('optional offers never count as blocking work in the bridge or lifecycle', () => {
  assert.match(bridge, /if \(!workerCompletionAllowed\(\{ busy: laneBusyOf\(entry\), pending: entry\.pending \}\)\) return false/)
  assert.match(bridge, /busy: \(s\.session\?\.turnActive \?\? false\) \|\| blockingPendingCount\(s\.pending\) > 0,/)
  assert.match(bridge, /busy: \(te\.session\?\.turnActive \?\? false\) \|\| blockingPendingCount\(te\.pending\) > 0,/)
  assert.match(crossTerminal, /\[\.\.\.entry\.pending\.values\(\)\]\.filter\(\(pending\) => !pending\?\.payload\?\.profileOffer\)/)
})

test('propose_profile is Assistant-room only and carries the owner uid', () => {
  const block = bridge.slice(bridge.indexOf("'read_profile'"), bridge.indexOf('// Tier 1 cross-ROOM peek'))
  assert.match(bridge, /const advertiseProfileOffers = profileOffersAdvertisedForKind\(roomKindCache\.peek\(\)\)/)
  assert.match(block, /\.\.\.\(personalProfileToolsAvailable\(entry\) && advertiseProfileOffers \? \[\s+tool\(\s+'propose_profile'/)
  assert.match(block, /'propose_profile'[\s\S]{0,3200}const refusal = profileProposeRefusal\(\{\s+kind: roomKindCache\.peek\(\),[\s\S]{0,500}if \(refusal\) return/)
  assert.match(block, /profileOfferStore\.propose\(args \|\| \{\}, \{ room, terminal: id, runtime: entry\.runtime, ownerUid: myServeUid \}\)/)
  const proposeBlock = block.slice(block.indexOf("'propose_profile'"))
  assert.doesNotMatch(proposeBlock, /editAccountProfile/, 'propose_profile only records a pending offer')
  assert.match(block, /'update_profile'[\s\S]{0,3000}editAccountProfile\(profileAccount\(\), args \|\| \{\}\)/)
})

test('an ignored offer card leaves the lane, every client, and the durable row at the turn limit', () => {
  const source = bridge.slice(bridge.indexOf('function dropIgnoredProfileOffers(s) {'), bridge.indexOf('// Switching a terminal to bypassPermissions must RETROACTIVELY'))
  const calls = { cast: [], cancelled: [], notified: [], settled: [], announced: 0 }
  let dropped = []
  const drop = new Function('profileOfferStore', 'myServeUid', 'cancelPendingDurablePermissions', 'bcast', 'pendingResolution', 'announce', `${source}; return dropIgnoredProfileOffers`)(
    { countTurn: (ids, { ownerUid }) => { assert.deepEqual([ids, ownerUid], [['a', 'b'], 'owner']); return dropped } }, 'owner',
    (_s, ids) => calls.cancelled.push(...ids), (event, payload) => calls.cast.push([event, payload.id, payload.decision]),
    (_p, result) => result, () => { calls.announced += 1 })
  const card = (offerId) => ({ payload: { profileOffer: { id: offerId } }, resolve: (result) => calls.settled.push([offerId, result.decision]) })
  const lane = { id: 'T', pending: new Map([['card-a', card('a')], ['question', { payload: { risk: 'ask' } }], ['card-b', card('b')]]), permNotifier: { resolve: (cardId) => calls.notified.push(cardId) } }
  drop(lane)
  assert.equal(lane.pending.size, 3)
  assert.equal(calls.announced, 0)
  dropped = ['a']
  drop(lane)
  assert.deepEqual([...lane.pending.keys()], ['question', 'card-b'], 'a real question and a newer offer stay')
  assert.deepEqual(calls, { cast: [['code-perm', 'card-a', 'deny']], cancelled: ['card-a'], notified: ['card-a'], settled: [['a', 'deny']], announced: 1 })
})

test('only person-sent turns count, and before that turn raises its own offers', () => {
  const settle = bridge.slice(bridge.indexOf('const turnDrain = planPendingDrain('))
  const count = settle.indexOf('if (completedCommandCids.length) dropIgnoredProfileOffers(entry)')
  assert.ok(count > 0)
  assert.ok(count < settle.indexOf('raiseProfileOfferCard(record)'))
  assert.ok(count < settle.indexOf('reRaisePendingProfileOffers()'))
})
