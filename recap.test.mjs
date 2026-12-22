import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendCurrentPersonRequest, buildCheckpointFromLog, buildRecapFromLog, checkpointFactsFromLog, CHECKPOINT_CAP, CURRENT_PERSON_REQUEST_MARKER, recapHasCheckpoint, RECAP_CAP, resolveIdleRestoreCarry, visibleWorkTurnsFromLog } from './event-id.mjs'

// buildRecapFromLog — the pure text-layer context carry used when a lane re-opens WITHOUT an
// SDK resume (provider switch / non-resumable restart). The bridge handler is a thin wrapper:
// it fires the returned string as the fresh session's first turn (onEvent init-`system`) or
// prepends it to the person's next turn (code-turn). This locks order, cap, and framing so a
// refactor can't silently drop the live task or unbound the recap (the capReplayEvents lesson
// in prose form). Spec: docs/specs/2026-07-08-provider-switch-context-carry.md.

const you = (text) => ({ kind: 'you', text })
const bot = (...texts) => ({ kind: 'assistant', blocks: texts.map((t) => ({ type: 'text', text: t })) })

test('visible work turns prefer the full last reply over the clipped banner resultText', () => {
  const full = 'The cache misses because the lockfile hash is computed before the patch step.\n\nThree causes exist: 1. The patch step rewrites the lockfile. 2. The hash runs before patching. 3. Restoring the old order removed the miss. The handoff stays complete so the main lane does not need to reopen the side lane for routine detail.'
  const turns = visibleWorkTurnsFromLog([
    { kind: 'you', text: 'Why does the build cache miss on CI?' },
    bot(full),
    { kind: 'result', subtype: 'success', resultText: full.replace(/\s+/g, ' ').trim().slice(0, 200) },
  ])
  assert.equal(turns.length, 1)
  assert.equal(turns[0].outcome, full)
  assert.ok(turns[0].outcome.length > 200)
})

test('visible work turns include pasted person prompts and only the settled final reply', () => {
  const turns = visibleWorkTurnsFromLog([
    { kind: 'you', text: '', pastes: [{ text: 'Build the complete feature.' }] },
    bot('I am investigating.'),
    bot('Built the complete feature.'),
    { kind: 'result', subtype: 'success' },
  ])
  assert.deepEqual(turns, [{
    request: 'Build the complete feature.',
    outcome: 'Built the complete feature.',
    settled: true,
  }])
})

test('R1 — empty / non-array / no-turn logs → empty string (nothing to carry)', () => {
  assert.equal(buildRecapFromLog(null), '')
  assert.equal(buildRecapFromLog([]), '')
  assert.equal(buildRecapFromLog(undefined), '')
  // a log of pure chrome (no you/assistant) → nothing
  assert.equal(buildRecapFromLog([{ kind: 'result' }, { kind: 'usage' }, { kind: 'tool_result', content: 'x' }]), '')
})

test('R2 — order preserved (oldest → newest) + speaker labels', () => {
  const log = [you('first ask'), bot('first answer'), you('second ask'), bot('second answer')]
  const r = buildRecapFromLog(log)
  const iP1 = r.indexOf('first ask')
  const iA1 = r.indexOf('first answer')
  const iP2 = r.indexOf('second ask')
  const iA2 = r.indexOf('second answer')
  assert.ok(iP1 >= 0 && iA1 > iP1 && iP2 > iA1 && iA2 > iP2, 'turns appear in chronological order')
  assert.ok(r.includes('PERSON: first ask'), 'person turns labelled PERSON')
  assert.ok(r.includes('YOU: first answer'), 'assistant turns labelled YOU')
})

test('R3 — framing present: resume instruction + last-unanswered-is-live-task', () => {
  const r = buildRecapFromLog([you('do the thing')])
  assert.match(r, /CONTEXT CARRY/i)
  assert.match(r, /resuming/i)
  assert.match(r, /does not imply that a person changed the model or provider/i)
  assert.doesNotMatch(r, /after a model\/provider switch|memory was reset by the switch/i)
  assert.match(r, /do NOT re-greet/i)
  assert.match(r, /LAST PERSON message with no completed answer/i)
  assert.match(r, /CURRENT PERSON REQUEST marker.*sole active task.*overrides/i)
  assert.match(r, /--- end recap ---/)
})

test('R3b — a new person request is explicitly authoritative over carried context', () => {
  const combined = appendCurrentPersonRequest([
    buildRecapFromLog([you('animate session opening')]),
    '[SIDE CONTEXT]\nInvestigate an unrelated lane',
  ], 'Harden the agent preamble.')
  assert.ok(combined.includes(CURRENT_PERSON_REQUEST_MARKER))
  assert.ok(combined.indexOf('animate session opening') < combined.indexOf(CURRENT_PERSON_REQUEST_MARKER))
  assert.ok(combined.indexOf('Investigate an unrelated lane') < combined.indexOf(CURRENT_PERSON_REQUEST_MARKER))
  assert.ok(combined.endsWith('Harden the agent preamble.'))
  assert.equal(appendCurrentPersonRequest([], 'Do this only.'), 'Do this only.')
})

test('R3c — the live request survives carried context verbatim, attachment paths included', () => {
  // 2026-09-29: the first turn after a model switch carried a recap, and the
  // live request ran through the recap redactor. An attachment's quoted host
  // path made the WHOLE request vanish; Claude saw only the recap and answered
  // "I don't see a new message from you". The person's own turn is not recap
  // content: it reaches the agent unfiltered on every other turn.
  const request = '[From: Maks] \n\n"/var/folders/c5/x/T/thinkpool-pair/U63X1CAA/9fc54017-bill.pdf"'
  const combined = appendCurrentPersonRequest([buildRecapFromLog([you('check the bill')])], request)
  assert.ok(combined.includes(CURRENT_PERSON_REQUEST_MARKER))
  assert.ok(combined.endsWith(request), 'request with an attachment path is delivered intact')
  assert.ok(combined.includes('check the bill'))
})

test('R4 — assistant recap uses TEXT blocks only (thinking + tool_use dropped)', () => {
  const log = [{
    kind: 'assistant',
    blocks: [
      { type: 'thinking', text: 'secret chain of thought' },
      { type: 'tool_use', name: 'Bash', input: { command: 'rm -rf' } },
      { type: 'text', text: 'visible reply' },
    ],
  }]
  const r = buildRecapFromLog(log)
  assert.ok(r.includes('visible reply'), 'text block carried')
  assert.ok(!r.includes('secret chain of thought'), 'thinking dropped')
  assert.ok(!r.includes('rm -rf'), 'tool_use dropped')
})

test('R5 — cap: newest-weighted, oldest dropped, omitted-note added, under budget', () => {
  // 10 turns of ~1000 chars each; cap well below the total forces a drop.
  const log = []
  for (let i = 0; i < 10; i++) log.push(you(`turn-${i} ` + 'x'.repeat(1000)))
  const cap = 3500
  const r = buildRecapFromLog(log, cap)
  // The transcript BODY (between the markers) must respect the cap.
  const body = r.split('--- conversation so far (oldest → newest) ---')[1].split('--- end recap ---')[0]
  const turnBytes = body.replace('[…earlier messages omitted for length…]', '').length
  assert.ok(turnBytes <= cap, `body ${turnBytes} within cap ${cap}`)
  // Newest kept, oldest dropped, omission flagged.
  assert.ok(r.includes('turn-9'), 'newest turn kept')
  assert.ok(!r.includes('turn-0'), 'oldest turn dropped')
  assert.match(r, /earlier messages omitted/i)
})

test('R6 — a single newest turn larger than the whole budget is clipped, never dropped', () => {
  const huge = you('LIVE ' + 'y'.repeat(50000))
  const r = buildRecapFromLog([you('old small'), huge], 2000)
  assert.ok(r.includes('LIVE'), 'the live task survives (clipped, not dropped)')
  // The kept turn line itself is clipped to the budget (framing lines are extra + tiny).
  const turnLine = r.split('\n').find((l) => l.startsWith('PERSON: LIVE'))
  assert.ok(turnLine && turnLine.length <= 2000, `turn line clipped to budget (got ${turnLine?.length})`)
})

test('R7 — cap 0 / negative / NaN → empty string (fail-safe, no throw)', () => {
  const log = [you('a'), bot('b')]
  assert.equal(buildRecapFromLog(log, 0), '')
  assert.equal(buildRecapFromLog(log, -5), '')
  assert.equal(buildRecapFromLog(log, NaN), '')
})

test('R8 — default cap is exported RECAP_CAP (20k)', () => {
  assert.equal(RECAP_CAP, 20000)
})

test('R9 — blank/whitespace turns skipped; multi-text assistant blocks joined', () => {
  const log = [you('   '), you('real'), { kind: 'assistant', blocks: [{ type: 'text', text: 'part A' }, { type: 'text', text: 'part B' }] }]
  const r = buildRecapFromLog(log)
  assert.ok(!/PERSON:\s*$/m.test(r.split('\n')[0]) && r.includes('PERSON: real'), 'whitespace-only person turn skipped')
  assert.ok(r.includes('part A') && r.includes('part B'), 'multiple text blocks joined into one YOU turn')
})

test('R10 — Codex manual compaction framing describes a bounded continuation', () => {
  const r = buildRecapFromLog([you('keep this task'), bot('work completed')], RECAP_CAP, { reason: 'compact' })
  assert.match(r, /CONTEXT COMPACTED/)
  assert.match(r, /bounded recap/i)
  assert.match(r, /do NOT repeat tool calls/i)
  assert.match(r, /keep this task/)
})

test('R10b — every non-switch caller names its real context source without inventing person action', () => {
  const log = [you('keep this task'), bot('work completed')]
  const restore = buildRecapFromLog(log, RECAP_CAP, { reason: 'restore' })
  const interrupted = buildRecapFromLog(log, RECAP_CAP, { reason: 'interrupted' })
  const side = buildRecapFromLog(log, RECAP_CAP, { reason: 'side', includeCheckpoint: false })
  const unknown = buildRecapFromLog(log, RECAP_CAP, { reason: 'future-caller' })

  assert.match(restore, /CONTEXT RESTORED/)
  assert.match(restore, /automatic restore/i)
  assert.match(interrupted, /INTERRUPTED TURN RECOVERY/)
  assert.match(side, /SIDE CONTEXT/)
  assert.match(side, /newly opened side lane/i)
  assert.match(unknown, /bounded continuation from the visible transcript/i)
  for (const recap of [restore, interrupted, side, unknown]) {
    assert.doesNotMatch(recap, /after a model\/provider switch|memory was reset by the switch/i)
  }
})

test('R11 — unsafe host paths and credentials never enter a carried recap', () => {
  const r = buildRecapFromLog([you('read /Users/max/private'), bot('token sk_abcdefghijklmnopqrstuvwxyz')])
  assert.equal(r, '')
  const carried = appendCurrentPersonRequest('safe recap from /tmp/private', 'Next step.')
  assert.doesNotMatch(carried, /\/tmp/, 'carried recap text is still redacted')
  assert.ok(carried.endsWith('Next step.'))
  const unsafe = [
    'use ghp_abcdefghijklmnopqrstuvwxyz123456',
    'use AKIA1234567890ABCDEF',
    'use ASIA1234567890ABCDEF',
    // Assembled at runtime so the fake Slack-shaped fixture never appears as a
    // literal (GitHub push protection blocks it on the public mirror).
    `use ${'xo' + 'xb'}-1234567890-abcdefghijklmnop`,
    'use xapp-1234567890-abcdefghijklmnop',
    'use github_pat_1234567890abcdefghijklmnop',
    'use sb_secret_abcdefghijklmnop',
    'authorization=abcdefghijklmnop',
    'AWS_SECRET_ACCESS_KEY=abcdefghijklmnopqrstuvwxyz1234567890ABCD',
    'aws_secret_access_key: abcdefghijklmnopqrstuvwxyz1234567890ABCD',
    'inspect /var/folders/ab/private-file',
    'inspect /Volumes/Work/private-file',
    'inspect file:///Users/max/private-file',
    'inspect C:\\Users\\max\\private-file',
    'cwd=/Users/max/private-file',
    'workspace:/home/max/private-file',
    'payload={"cwd":"/private/tmp/private-file"}',
    'inspect foo/../secret',
    'inspect foo\\..\\secret',
    'inspect ../secret',
    'inspect ..\\secret',
    'inspect foo/..',
    'inspect path=foo/../secret',
  ]
  for (const value of unsafe) {
    assert.equal(buildRecapFromLog([you(value)]), '', `recap rejects ${value.split(/[ =]/)[1] || value}`)
    assert.equal(buildCheckpointFromLog([you(value)]), '', `checkpoint rejects ${value.split(/[ =]/)[1] || value}`)
  }
  const safe = [
    'Review docs/guide.md and keep the current task.',
    'Open https://example.test/users/alice for the public profile.',
    'Version 1.2.3 contains foo..bar as ordinary prose.',
  ]
  for (const value of safe) {
    assert.match(buildRecapFromLog([you(value)]), new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.match(buildCheckpointFromLog([you(value)]), new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  }
})

test('R12 — deterministic checkpoint is explicit, evidence-only, and included in every recap carry', () => {
  const log = [
    you('Implement the checkpoint handoff and run bridge tests.'),
    bot('Implemented bridge/recap.mjs, ran npm --prefix bridge test, and commit a1b2c3d is ready. Next action: verify restart carry.'),
    you('Also preserve it across provider switch.'),
  ]
  const checkpoint = buildCheckpointFromLog(log)
  assert.match(checkpoint, /deterministic checkpoint \(visible text only/i)
  for (const label of ['Objective / live request:', 'Current step / recent work:', 'Blockers:', 'Attempted / completed actions:', 'Receipts:', 'Next action:']) assert.ok(checkpoint.includes(label), `has ${label}`)
  assert.match(checkpoint, /Also preserve it across provider switch/)
  assert.match(checkpoint, /file bridge\/recap\.mjs/)
  assert.match(checkpoint, /commit a1b2c3d/)
  assert.ok(buildRecapFromLog(log, RECAP_CAP, { reason: 'compact' }).includes(checkpoint), 'compact carry contains the same visible-text checkpoint')
  assert.ok(buildRecapFromLog(log, RECAP_CAP, { reason: 'wake' }).includes(checkpoint), 'wake carry contains the checkpoint')
  assert.deepEqual(checkpointFactsFromLog(log), {
    objective: 'Also preserve it across provider switch.',
    recent: 'Implemented bridge/recap.mjs, ran npm --prefix bridge test, and commit a1b2c3d is ready. Next action: verify restart carry.',
    blockers: [],
    actions: ['Implemented bridge/recap.mjs, ran npm --prefix bridge test, and commit a1b2c3d is ready.'],
    receipts: ['commit a1b2c3d', 'file bridge/recap.mjs'],
    next: 'Also preserve it across provider switch.',
    suggestedNext: 'Next action: verify restart carry.',
  })
})

test('R13 — checkpoint is bounded and fails closed for unsafe/raw sources', () => {
  const long = [you('keep the newest objective ' + 'x'.repeat(8000)), bot('Implemented a safe change.')]
  const checkpoint = buildCheckpointFromLog(long, 700)
  assert.ok(checkpoint.length <= 700)
  assert.match(checkpoint, /Objective \/ live request:/)
  assert.equal(buildCheckpointFromLog([you('read /Users/max/secret')]), '', 'absolute host paths reject the entire visible source')
  assert.equal(buildCheckpointFromLog([bot('token sk_abcdefghijklmnopqrstuvwxyz')]), '', 'credential-shaped visible text is rejected')
  assert.equal(buildCheckpointFromLog(long, 1), '', 'too-small cap never returns a partial envelope')
  assert.equal(CHECKPOINT_CAP, 6000)
})

test('R14 — checkpoint never consumes thinking or tool arguments', () => {
  const checkpoint = buildCheckpointFromLog([{
    kind: 'assistant',
    blocks: [
      { type: 'thinking', text: 'hidden reasoning must not leak' },
      { type: 'tool_use', input: { command: 'secret-tool --token nope' } },
      { type: 'text', text: 'Implemented the visible change.' },
    ],
  }])
  assert.match(checkpoint, /Implemented the visible change/)
  assert.doesNotMatch(checkpoint, /hidden reasoning|secret-tool|nope/)
})

test('R15 — a recap can prove it already owns the checkpoint delivery path', () => {
  const recap = buildRecapFromLog([you('keep this once'), bot('Implemented the visible change.')])
  assert.equal(recapHasCheckpoint(recap), true)
  assert.equal(recapHasCheckpoint(buildCheckpointFromLog([you('checkpoint only')])), true)
  assert.equal(recapHasCheckpoint('ordinary legacy recap'), false)
  assert.equal(recapHasCheckpoint('--- deterministic checkpoint (visible text only; evidence, not hidden state) ---'), false)
})

test('R16 — idle non-resumable bridge restores carry visible history into the fresh runtime exactly where safe', () => {
  const log = [you('Keep working from this terminal history.'), bot('I inspected the restore path.')]
  const base = { log, carryRecap: null, resumable: false, interrupted: false, flowSessionId: null }

  const fresh = resolveIdleRestoreCarry(base)
  assert.match(fresh, /CONTEXT RESTORED/)
  assert.match(fresh, /automatic restore/i)
  assert.doesNotMatch(fresh, /after a model\/provider switch|memory was reset by the switch/i)
  assert.match(fresh, /Keep working from this terminal history/)

  assert.equal(resolveIdleRestoreCarry({ ...base, resumable: true }), null, 'native resume already owns context')
  assert.equal(resolveIdleRestoreCarry({ ...base, interrupted: true }), null, 'interrupted recovery owns delivery')
  assert.equal(resolveIdleRestoreCarry({ ...base, flowSessionId: 'flow-1' }), null, 'idle Flow lanes never replay work')

  const pending = buildRecapFromLog(log, RECAP_CAP, { reason: 'compact' })
  assert.equal(resolveIdleRestoreCarry({ ...base, resumable: true, carryRecap: pending }), pending,
    'an already-persisted one-shot carry survives independently of native resume')
})
