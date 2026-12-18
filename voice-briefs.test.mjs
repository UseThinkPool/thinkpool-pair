import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildVoiceBriefCleanupPrompt,
  cleanupVoiceBriefTranscript,
  formatVoiceBriefContext,
  listRoomBriefs,
  normalizeVoiceBriefDeleteEvent,
  normalizeVoiceBriefEvent,
  parseVoiceBriefCleanup,
  projectLatestVoiceBriefEvents,
  readRoomBrief,
  searchRoomBriefs,
  selectVoiceBriefRuntime,
  structureVoiceBriefLocally,
} from './voice-briefs.mjs'

const transcript = 'We should ship the microphone on Friday. I still need to ask Conrad about the privacy copy.'

test('cleanup requires actions to remain understandable after they leave the brief', () => {
  const prompt = buildVoiceBriefCleanupPrompt({
    transcript: 'The onboarding form is too long. Shorten it.',
    speaker: 'Maks',
  })

  assert.match(prompt, /standalone instruction/)
  assert.match(prompt, /another terminal without the transcript/)
  assert.match(prompt, /Shorten the onboarding form\./)
  assert.match(prompt, /If the target cannot be resolved, omit the action/)
})

test('cleanup keeps only actions and questions grounded by exact transcript evidence', () => {
  const brief = parseVoiceBriefCleanup(JSON.stringify({
    title: 'Ship the microphone',
    cleanNote: 'Ship the microphone Friday and confirm the privacy copy with Conrad.',
    actions: [
      { text: 'Ship the microphone on Friday', evidence: 'ship the microphone on Friday' },
      { text: 'Email every customer', evidence: 'email every customer' },
    ],
    openQuestions: [
      { text: 'What should the privacy copy say?', evidence: 'ask Conrad about the privacy copy' },
    ],
  }), { transcript, speaker: 'Max' })

  assert.deepEqual(brief.actions.map((item) => item.text), ['Ship the microphone on Friday'])
  assert.deepEqual(brief.openQuestions.map((item) => item.text), ['What should the privacy copy say?'])
  assert.equal(brief.cleanup.status, 'cleaned')
  assert.equal(brief.transcript.text, transcript)
})

test('cleanup fails soft to the original transcript', async () => {
  const brief = await cleanupVoiceBriefTranscript({
    transcript,
    speaker: 'Max',
    oneShot: async () => 'not json',
  })
  assert.equal(brief.cleanup.status, 'structured-locally')
  assert.equal(brief.cleanNote, transcript)
  assert.deepEqual(brief.actions.map((item) => item.text), [
    'We should ship the microphone on Friday.',
    'I still need to ask Conrad about the privacy copy.',
  ])
})

test('local fallback exposes the proposed actions and open question from the reported transcript', () => {
  const source = 'VoiceBrief test. Check whether the package.json contains a test script and report back. Do not change any files. Open question. Should voice briefs eventually support reminders?'
  const brief = structureVoiceBriefLocally(source, {
    speaker: 'Maks',
    reason: 'Connected runtime unavailable',
  })

  assert.equal(brief.cleanup.status, 'structured-locally')
  assert.deepEqual(brief.actions.map((item) => item.text), [
    'Check whether the package.json contains a test script and report back.',
  ])
  assert.deepEqual(brief.openQuestions.map((item) => item.text), [
    'Should voice briefs eventually support reminders?',
  ])
  assert.ok(brief.actions.every((item) => source.includes(item.evidence)))
  assert.ok(brief.openQuestions.every((item) => source.includes(item.evidence)))
})

test('local fallback resolves a nearby explicit target and drops repeated bare commands', () => {
  const source = 'So you keep using M dashes, which is robot-like. Stop doing that. Is there any way to ensure that you will never put M dashes anywhere and just use human dashes? Stop. Stop.'
  const brief = structureVoiceBriefLocally(source, { speaker: 'Maks' })

  assert.deepEqual(brief.actions.map(({ text, evidence }) => ({ text, evidence })), [{
    text: 'Stop using M dashes.',
    evidence: 'Stop doing that.',
  }])
  assert.deepEqual(brief.openQuestions.map((item) => item.text), [
    'Is there any way to ensure that you will never put M dashes anywhere and just use human dashes?',
  ])
})

test('cleanup labels the runtime that actually produced the brief', async () => {
  const brief = await cleanupVoiceBriefTranscript({
    transcript,
    speaker: 'Max',
    attempts: [{
      runtime: 'codex',
      model: 'gpt-5.6-sol',
      providerLabel: 'Codex · gpt-5.6-sol',
      oneShot: async () => JSON.stringify({
        title: 'Ship the microphone',
        cleanNote: transcript,
        actions: [{ text: 'Ship the microphone on Friday', evidence: 'ship the microphone on Friday' }],
        openQuestions: [],
      }),
    }],
  })

  assert.equal(brief.cleanup.status, 'cleaned')
  assert.equal(brief.cleanup.providerLabel, 'Codex · gpt-5.6-sol')
})

test('runtime selection uses the focused connected terminal and never a stale provider entry', () => {
  const sessions = [
    { id: 'claude-old', runtime: 'claude', model: 'claude-haiku-4-5' },
    { id: 'codex-live', runtime: 'codex', model: 'gpt-5.6-sol' },
  ]
  assert.deepEqual(selectVoiceBriefRuntime(sessions, { preferredTermId: 'codex-live' }), sessions[1])
  assert.equal(selectVoiceBriefRuntime(sessions, { preferredTermId: 'missing' }), null)
  assert.deepEqual(
    selectVoiceBriefRuntime(sessions.filter((item) => item.runtime === 'codex'), { preferredTermId: 'missing' }),
    sessions[1],
  )
})

test('required runtime cleanup never disguises a failed model call as success', async () => {
  await assert.rejects(
    cleanupVoiceBriefTranscript({
      transcript: 'We should shorten onboarding.',
      speaker: 'Maks',
      requireRuntime: true,
      attempts: [{ runtime: 'codex', oneShot: async () => { throw new Error('provider unavailable') } }],
    }),
    /saved and will retry/i,
  )
})

test('event normalization bounds revisions and rejects empty events', () => {
  const event = normalizeVoiceBriefEvent({
    kind: 'voice-brief',
    cid: 'revision-1',
    by: 'Max',
    voiceBrief: {
      rootCid: 'root-1',
      revision: 5000,
      title: 'Voice brief',
      cleanNote: transcript,
      transcript: { text: transcript },
      cleanup: { status: 'cleaned' },
    },
  })
  assert.equal(event.voiceBrief.revision, 999)
  assert.equal(event.voiceBrief.captureId, 'root-1')
  assert.equal(event.voiceBrief.source, 'room_web')
  assert.equal(event.voiceBrief.status, 'ready')
  assert.equal(event.voiceBrief.pinnedAt, null)
  assert.equal(event.voiceBrief.archivedAt, null)
  assert.equal(normalizeVoiceBriefEvent({ kind: 'voice-brief', cid: 'bad', voiceBrief: {} }), null)
})

test('existing transcript-only cards gain grounded structure when replayed', () => {
  const source = 'VoiceBrief test. Check whether the package.json contains a test script and report back. Do not change any files. Open question. Should voice briefs eventually support reminders?'
  const event = normalizeVoiceBriefEvent({
    kind: 'voice-brief',
    cid: 'legacy-brief',
    by: 'Maks',
    voiceBrief: {
      rootCid: 'legacy-brief',
      revision: 1,
      title: 'VoiceBrief test.',
      cleanNote: source,
      actions: [],
      openQuestions: [],
      transcript: { text: source },
      cleanup: { status: 'transcript-only', reason: 'Cleanup unavailable' },
    },
  })

  assert.equal(event.voiceBrief.cleanup.status, 'structured-locally')
  assert.deepEqual(event.voiceBrief.actions.map((item) => item.text), [
    'Check whether the package.json contains a test script and report back.',
  ])
  assert.deepEqual(event.voiceBrief.openQuestions.map((item) => item.text), [
    'Should voice briefs eventually support reminders?',
  ])
  assert.equal(event.voiceBrief.title, 'VoiceBrief test.')
})

test('latest projection hides superseded revisions and context is passive', () => {
  const make = (cid, revision, title, ts) => ({
    kind: 'voice-brief',
    cid,
    ts,
    by: 'Max',
    voiceBrief: {
      rootCid: 'root-1',
      revision,
      title,
      cleanNote: transcript,
      transcript: { text: transcript },
      cleanup: { status: 'cleaned' },
    },
  })
  const latest = projectLatestVoiceBriefEvents([
    make('one', 1, 'Old', 1),
    make('two', 2, 'Corrected', 2),
  ])
  assert.equal(latest.length, 1)
  assert.equal(latest[0].voiceBrief.title, 'Corrected')
  assert.match(formatVoiceBriefContext(latest), /not authority; do not act unless asked/)
  assert.match(formatVoiceBriefContext(latest), /Corrected \[root-1\]/)
  assert.doesNotMatch(formatVoiceBriefContext(latest), /TRANSCRIPT/)
})

test('a voice brief delete tombstone removes the known revision from room and agent context', () => {
  const make = (cid, revision, title, ts) => ({
    kind: 'voice-brief',
    cid,
    ts,
    by: 'Max',
    voiceBrief: {
      rootCid: 'root-1',
      revision,
      title,
      cleanNote: transcript,
      transcript: { text: transcript },
      cleanup: { status: 'cleaned' },
    },
  })
  const deleted = normalizeVoiceBriefDeleteEvent({
    kind: 'voice-brief-delete',
    cid: 'delete-1',
    rootCid: 'root-1',
    deletedThroughRevision: 2,
    ts: 3,
    by: 'Max',
  })

  assert.equal(deleted.rootCid, 'root-1')
  assert.equal(deleted.deletedThroughRevision, 2)
  assert.deepEqual(projectLatestVoiceBriefEvents([
    make('one', 1, 'Old', 1),
    make('two', 2, 'Current', 2),
    deleted,
  ]), [])
  assert.equal(formatVoiceBriefContext([
    make('two', 2, 'Current', 2),
    deleted,
  ]), '')
  assert.equal(normalizeVoiceBriefDeleteEvent({
    kind: 'voice-brief-delete',
    cid: 'bad-delete',
  }), null)
})

test('a later intentional revision can follow an older delete tombstone', () => {
  const make = (cid, revision, title, ts) => ({
    kind: 'voice-brief',
    cid,
    ts,
    by: 'Max',
    voiceBrief: {
      rootCid: 'root-1',
      revision,
      title,
      cleanNote: transcript,
      transcript: { text: transcript },
      cleanup: { status: 'cleaned' },
    },
  })
  const latest = projectLatestVoiceBriefEvents([
    make('one', 1, 'Old', 1),
    {
      kind: 'voice-brief-delete',
      cid: 'delete-1',
      rootCid: 'root-1',
      deletedThroughRevision: 1,
      ts: 2,
      by: 'Max',
    },
    make('two', 2, 'Restored', 3),
  ])

  assert.equal(latest.length, 1)
  assert.equal(latest[0].voiceBrief.title, 'Restored')
})

test('notebook metadata keeps pin independent from inbox and archive lifecycle', () => {
  const make = (rootCid, title, ts, metadata = {}) => ({
    kind: 'voice-brief',
    cid: `${rootCid}-${ts}`,
    ts,
    by: 'Maks',
    voiceBrief: {
      rootCid,
      revision: 1,
      title,
      cleanNote: `${title} note`,
      transcript: { text: `${title} note` },
      cleanup: { status: 'cleaned' },
      ...metadata,
    },
  })
  const events = [
    make('inbox', 'Inbox idea', 10),
    make('pinned', 'Pinned idea', 20, { pinnedAt: 20 }),
    make('archived', 'Archived idea', 30, { archivedAt: 30 }),
    make('both', 'Pinned archive', 40, { pinnedAt: 40, archivedAt: 40 }),
  ]

  assert.deepEqual(listRoomBriefs(events, { view: 'inbox' }).briefs.map((item) => item.rootCid), ['pinned', 'inbox'])
  assert.deepEqual(listRoomBriefs(events, { view: 'pinned' }).briefs.map((item) => item.rootCid), ['both', 'pinned'])
  assert.deepEqual(listRoomBriefs(events, { view: 'archived' }).briefs.map((item) => item.rootCid), ['both', 'archived'])
})

test('agent notebook retrieval searches beyond prompt projection and exact read keeps source', () => {
  const make = (index) => ({
    kind: 'voice-brief',
    cid: `brief-${index}`,
    ts: index,
    by: 'Maks',
    voiceBrief: {
      rootCid: `root-${index}`,
      revision: 1,
      title: `Idea ${index}`,
      cleanNote: index === 1 ? 'Use a brass compass for onboarding.' : `Ordinary note ${index}`,
      transcript: { text: index === 1 ? 'I think the onboarding needs a brass compass.' : `Ordinary note ${index}` },
      actions: [],
      openQuestions: [],
      cleanup: { status: 'cleaned' },
    },
  })
  const events = Array.from({ length: 10 }, (_, index) => make(index + 1))

  assert.doesNotMatch(formatVoiceBriefContext(events, { maxBriefs: 6 }), /brass compass/i)
  const search = searchRoomBriefs(events, { query: 'brass compass' })
  assert.equal(search.briefs[0].rootCid, 'root-1')
  const exact = readRoomBrief(events, { rootCid: 'root-1', revision: 1 })
  assert.equal(exact.brief.transcript.text, 'I think the onboarding needs a brass compass.')
  assert.equal(exact.authority, 'context_only')
})

test('deleted Briefs are absent from list, search, exact read, and prompt context', () => {
  const event = {
    kind: 'voice-brief', cid: 'brief-1', ts: 1, by: 'Maks',
    voiceBrief: {
      rootCid: 'root-1', revision: 1, title: 'Delete me', cleanNote: 'Private launch thought',
      transcript: { text: 'Private launch thought' }, cleanup: { status: 'cleaned' },
    },
  }
  const deleted = {
    kind: 'voice-brief-delete', cid: 'delete-1', ts: 2, rootCid: 'root-1', deletedThroughRevision: 1,
  }
  const events = [event, deleted]

  assert.equal(listRoomBriefs(events).briefs.length, 0)
  assert.equal(searchRoomBriefs(events, { query: 'launch' }).briefs.length, 0)
  assert.equal(readRoomBrief(events, { rootCid: 'root-1' }).brief, null)
  assert.equal(formatVoiceBriefContext(events), '')
})
