#!/usr/bin/env node
/* Contract test for B2 cross-terminal peek (read_terminal tool formatting).
   Spec: docs/specs/2026-06-28-cross-terminal-awareness.md
   Run: node bridge/test-cross-terminal.mjs  (exit 0 = all invariants hold) */
import assert from 'node:assert/strict'
import { CONVERSATION, conversationIncludesFor, conversationRows, formatConversation, readConversationHistory, digestLogEvent, cleanPtyTail, formatPeek, PEEK, readTerminalBudgetDecision, readTerminalTurnBudgetDecision, siblingsOf, resolveSibling, crossPostDecision, CROSSPOST, crossPostNeedsCard, spawnDecision, SPAWN, maxSpawnedFor, recentSpawnCount, CROSSROOM, formatPairRoster, pairKeyFor, pairTopic, crossRoomPostDecision, CROSSROOM_POST, formatRoomNow, ROOMNOW, closeLaneDecision, closableLanes, formatClosableHint, CLOSABLE_HINT_MAX, nativeClaudeProviderAccessFailed, preferredHermesClaudeReviewModel, nativeClaudeFallbackHint, buildDispatchPreview, authorizeDispatchApproval, authorizeDirectDispatch, dispatchCapSnapshot, verifyDurableDispatchAuthority, activeWorkerCapacityDecision, machineCapacityDecision, countActiveDispatchedWorkers, countMachineRuntimeLanes, normalizeDispatchArgs } from './cross-terminal.mjs'

let fails = 0
const ok = (cond, msg) => { if (!cond) { console.error('✗', msg); fails++ } else { console.log('✓', msg) } }

// ── digestLogEvent: only lane-WORK kinds survive ──
ok(digestLogEvent({ kind: 'you', by: 'ben', text: 'run the tests' }) === 'ben: run the tests', 'you → "name: text"')
ok(digestLogEvent({ kind: 'assistant', blocks: [{ type: 'text', text: 'on it' }, { type: 'tool_use', name: 'Bash' }] }) === 'assistant: on it → Bash', 'assistant text + tool name')
ok(digestLogEvent({ kind: 'result', subtype: 'error_max_turns' }) === 'turn ended — error_max_turns', 'non-success result surfaces')
ok(digestLogEvent({ kind: 'result', subtype: 'success' }) === '', 'success result is skipped')
ok(digestLogEvent({ kind: 'chat', text: 'lol' }) === '', 'room chat is not lane work')
ok(digestLogEvent(null) === '', 'null is safe')

// ── cleanPtyTail: strips ANSI, returns last N real lines ──
const raw = 'line one\x1b[31m\nline two\x1b[0m\n\n\x1b]0;title\x07line three\n'
const tail = cleanPtyTail(raw, 2)
ok(tail.length === 2, 'returns N lines')
ok(tail[1] === 'line three', 'keeps the most recent line, ANSI/OSC stripped')
ok(!tail.join('\n').includes('\x1b'), 'no escape bytes remain')

// ── formatPeek: empty room ──
ok(formatPeek({ selfId: 'me', sessions: new Map(), terms: new Map() }).includes('No other terminals'), 'empty roster message')

// ── formatPeek: self is excluded; roster lists siblings ──
const sessions = new Map([
  ['me', { cmd: 'claude', log: [{ kind: 'you', by: 'a', text: 'mine' }] }],
  ['sibA1234567', { cmd: 'claude', log: [{ kind: 'you', by: 'zoe', text: 'install deps' }, { kind: 'assistant', blocks: [{ type: 'tool_use', name: 'Bash' }] }] }],
])
const terms = new Map([
  ['ptyB7654321', { cmd: 'bash', buf: 'building...\n$ npm test\nPASS\n' }],
])
const roster = formatPeek({ selfId: 'me', sessions, terms })
ok(!roster.includes('mine'), 'self terminal excluded from roster')
ok(roster.includes('sibA1234'), 'sibling agent listed by short ref')
ok(roster.includes('ptyB7654'), 'sibling shell listed by short ref')
ok(roster.includes('agent') && roster.includes('shell'), 'kinds labeled')

// ── formatPeek: read a structured sibling by short-ref ──
const readA = formatPeek({ selfId: 'me', sessions, terms, terminal: 'sibA1234' })
ok(readA.includes('zoe: install deps'), 'reads the sibling agent log')
ok(readA.includes('→ Bash'), 'compacts tool calls')
ok(readA.includes('· Working ·'), 'targeted agent read states the canonical lifecycle status')

const busyRead = formatPeek({
  selfId: 'me',
  sessions: new Map([['busy1234567', { cmd: 'hermes', session: { turnActive: true }, log: [{ kind: 'assistant', blocks: [{ type: 'tool_use', name: 'Bash' }] }] }]]),
  terms: new Map(),
  terminal: 'busy123',
})
ok(busyRead.includes('· Working ·'), 'targeted busy agent read stays in the canonical lifecycle vocabulary')

// A completed worker's final response is the handback the conductor must read
// exactly once. Preserve that one response beyond the ordinary activity cap,
// while an identical in-progress response remains compact.
const longHandbackTail = 'HANDOFF_TAIL_PROOF'
const longHandback = `${'verified finding '.repeat(80)}${longHandbackTail}`
const completedHandback = formatPeek({
  selfId: 'me',
  sessions: new Map([['done1234567', {
    cmd: 'claude',
    log: [
      { kind: 'assistant', blocks: [{ type: 'text', text: longHandback }] },
      { kind: 'result', subtype: 'success' },
    ],
  }]]),
  terms: new Map(),
  terminal: 'done1234',
  lines: 8,
})
ok(completedHandback.includes(longHandbackTail), 'completed worker read preserves the bounded final handback')
ok(completedHandback.length <= PEEK.finalAssistantCap + 500, 'completed handback remains globally bounded')

const workingHandback = formatPeek({
  selfId: 'me',
  sessions: new Map([['working1234567', {
    cmd: 'claude',
    session: { turnActive: true },
    log: [{ kind: 'assistant', blocks: [{ type: 'text', text: longHandback }] }],
  }]]),
  terms: new Map(),
  terminal: 'working1',
  lines: 8,
})
ok(!workingHandback.includes(longHandbackTail), 'working lane activity stays at the ordinary compact cap')

// ── formatPeek: read a PTY sibling by command substring ──
const readB = formatPeek({ selfId: 'me', sessions, terms, terminal: 'bash' })
ok(readB.includes('PASS'), 'reads the PTY scrollback tail')

// ── formatPeek: unknown terminal ──
ok(formatPeek({ selfId: 'me', sessions, terms, terminal: 'nope' }).includes('No terminal matches'), 'miss is reported')

// ── bounds: lines clamped to PEEK.maxLines ──
const many = { cmd: 'bash', buf: Array.from({ length: 500 }, (_, i) => `row ${i}`).join('\n') }
const clamped = formatPeek({ selfId: 'me', sessions: new Map(), terms: new Map([['x1', many]]), terminal: 'x1', lines: 9999 })
const bodyLines = clamped.split('\n').slice(1)   // drop the header line
ok(bodyLines.length <= PEEK.maxLines, `read clamped to maxLines (${bodyLines.length} <= ${PEEK.maxLines})`)
const implicit = formatPeek({ selfId: 'me', sessions: new Map(), terms: new Map([['x1', many]]), terminal: 'x1' })
ok(implicit.split('\n').slice(1).length <= 20, 'implicit read returns at most 20 recent lines')

// ROOM NOW is the default roster. One optional full-roster lookup is metered
// separately so discovery cannot consume worker-collection / final-review reads.
const firstRosterRead = readTerminalBudgetDecision()
ok(firstRosterRead.ok && firstRosterRead.rosterCount === 1 && firstRosterRead.targetedCount === 0, 'first full-roster lookup uses only the separate roster allowance')
const repeatedRosterRead = readTerminalBudgetDecision({ rosterCount: firstRosterRead.rosterCount })
ok(!repeatedRosterRead.ok && /ROOM NOW/.test(repeatedRosterRead.reason), 'repeated full-roster lookup is refused with ROOM NOW guidance')
const firstTargetedRead = readTerminalBudgetDecision({ targeted: true, rosterCount: firstRosterRead.rosterCount })
ok(firstTargetedRead.ok && firstTargetedRead.targetedCount === 1 && firstTargetedRead.rosterCount === 1, 'targeted transcript reads do not spend the roster allowance')
const exhaustedTargetedRead = readTerminalBudgetDecision({ targeted: true, targetedCount: PEEK.perTurnCap, rosterCount: PEEK.rosterPerTurnCap })
ok(!exhaustedTargetedRead.ok && exhaustedTargetedRead.targetedCount === PEEK.perTurnCap, 'targeted transcript cap still blocks runaway polling without incrementing past the cap')
const reconstructedTurnRead = readTerminalTurnBudgetDecision({
  targeted: true,
  targetedCount: PEEK.perTurnCap,
  rosterCount: PEEK.rosterPerTurnCap,
  budgetTurnRev: 8,
  currentTurnRev: 9,
})
ok(reconstructedTurnRead.ok && reconstructedTurnRead.targetedCount === 1 && reconstructedTurnRead.rosterCount === 0 && reconstructedTurnRead.budgetTurnRev === 9,
  'a reconstructed accepted turn lazily resets stale read allowances')
const sameTurnStillCapped = readTerminalTurnBudgetDecision({
  targeted: true,
  targetedCount: PEEK.perTurnCap,
  rosterCount: 0,
  budgetTurnRev: 9,
  currentTurnRev: 9,
})
ok(!sameTurnStillCapped.ok, 'the accepted-turn seam does not reset a cap inside one turn')

// ── names: the bug Maks caught — resolve/list terminals by HUMAN name ──
const named = new Map([
  ['902093c4-aaa', { cmd: 'claude', log: [{ kind: 'you', by: 'c', text: 'pivoting' }] }],
  ['5905ba8d-bbb', { cmd: 'claude', log: [{ kind: 'you', by: 'c', text: 'grugging' }] }],
  ['11211211-ccc', { cmd: 'codex', log: [{ kind: 'you', by: 'm', text: 'static terminal name' }] }],
])
const names = { '902093c4-aaa': 'Pivot', '5905ba8d-bbb': 'Grug', '11211211-ccc': 'T112' }
const sibsN = siblingsOf({ selfId: 'me', sessions: named, terms: new Map(), names })
ok(sibsN.find(x => x.id === '902093c4-aaa')?.name === 'Pivot', 'siblingsOf carries the human name')
ok(resolveSibling(sibsN, 'Pivot')?.id === '902093c4-aaa', 'resolve by exact name (case-insensitive)')
ok(resolveSibling(sibsN, 'grug')?.id === '5905ba8d-bbb', 'resolve by name (case-insensitive substring)')
ok(resolveSibling(sibsN, 't112')?.id === '11211211-ccc', 'an ordinal-looking static name resolves before positional rejection')
ok(formatPeek({ selfId: 'me', sessions: named, terms: new Map(), names }).includes('"Pivot"'), 'roster shows the name, not just the hash')
ok(formatPeek({ selfId: 'me', sessions: named, terms: new Map(), names, terminal: 'Pivot' }).includes('pivoting'), 'read a terminal by its name')
ok(formatPeek({ selfId: 'me', sessions: named, terms: new Map(), names, terminal: 'T112' }).includes('static terminal name'), 'read a terminal by an ordinal-looking static name')

// Native Claude account access is provider-wide: do not burn retries on aliases.
ok(nativeClaudeProviderAccessFailed('Your organization has disabled Claude subscription access. Use an API key.'), 'organization-disabled subscription is provider-wide')
ok(nativeClaudeProviderAccessFailed('Your organization has disabled Claude'), 'short SDK organization-disabled response is provider-wide')
ok(nativeClaudeProviderAccessFailed([{ kind: 'error', message: 'authentication_error: invalid x-api-key' }]), 'native Anthropic auth failure is provider-wide')
ok(!nativeClaudeProviderAccessFailed([{ kind: 'tool_result', message: 'GitHub authentication_error: invalid API key' }]), 'unrelated tool auth failure does not disable native Claude')
ok(!nativeClaudeProviderAccessFailed('Claude Sonnet is temporarily overloaded; retry later.'), 'transient model overload is not provider-wide')
const hermesModels = [
  { value: 'nous:anthropic/claude-opus-4.8' },
  { value: 'nous:anthropic/claude-sonnet-4.6' },
  { value: 'nous:openai/gpt-5.6-luna' },
]
ok(preferredHermesClaudeReviewModel(hermesModels) === 'nous:anthropic/claude-sonnet-4.6', 'Hermes review fallback prefers exact Nous Sonnet 4.6')
const fallbackHint = nativeClaudeFallbackHint({ parentRuntime: 'hermes', parentModels: hermesModels, targetRuntime: 'claude', targetLog: [{ kind: 'error', message: 'Your organization has disabled Claude subscription access.' }] })
ok(fallbackHint.includes('runtime="hermes"') && fallbackHint.includes('nous:anthropic/claude-sonnet-4.6'), 'Hermes parent receives exact visible fallback')
ok(/not structurally read-only/.test(fallbackHint) && /Do not retry Sonnet, Opus, Haiku/.test(fallbackHint), 'fallback preserves review boundary and stops provider alias retries')
ok(nativeClaudeFallbackHint({ parentRuntime: 'hermes', parentModels: hermesModels, targetRuntime: 'claude', targetLog: [{ kind: 'error', message: 'temporary overload' }] }) === '', 'no fallback hint for transient failure')

// ── identity stability: ordinals NEVER resolve; UUID/name survive a delete ──
// "Terminal 2/3" are positional client labels that renumber on delete — the bridge
// must refuse them so a delete can't re-point a cross-post at the wrong lane.
const three = new Map([
  ['2aaaaaaa-id1', { cmd: 'claude', log: [{ kind: 'you', by: 'c', text: 'one' }] }],   // UUID starts with "2"
  ['3bbbbbbb-id2', { cmd: 'claude', log: [{ kind: 'you', by: 'c', text: 'two' }] }],
  ['cccccccc-id3', { cmd: 'claude', log: [{ kind: 'you', by: 'c', text: 'three' }] }],
])
const nm3 = { '2aaaaaaa-id1': 'Alpha', '3bbbbbbb-id2': 'Beta', 'cccccccc-id3': 'Gamma' }
const sib3 = siblingsOf({ selfId: 'me', sessions: three, terms: new Map(), names: nm3 })
ok(resolveSibling(sib3, 'terminal 2') === null, 'ordinal "terminal 2" refused (positional, unstable)')
ok(resolveSibling(sib3, '2') === null, 'bare "2" does NOT fuzzy-match a UUID starting with 2')
ok(resolveSibling(sib3, 't3') === null, 'short ordinal "t3" refused')
ok(resolveSibling(sib3, 'Beta')?.id === '3bbbbbbb-id2', 'name resolves to its stable UUID')
ok(resolveSibling(sib3, '3bbbbbbb')?.id === '3bbbbbbb-id2', 'short ref resolves')
// delete the middle one — the others keep their UUIDs + names (no renumber)
three.delete('3bbbbbbb-id2')
const sib2 = siblingsOf({ selfId: 'me', sessions: three, terms: new Map(), names: nm3 })
ok(resolveSibling(sib2, 'Gamma')?.id === 'cccccccc-id3', 'after deleting the middle lane, "Gamma" still resolves to ITS uuid (no shift)')
ok(resolveSibling(sib2, 'Beta') === null, 'the deleted lane no longer resolves')
ok(resolveSibling(sib2, 'Alpha')?.id === '2aaaaaaa-id1', 'survivors are unaffected by a sibling delete')

// ── INV-4: cross-post gate (kill-switch / loop-breaker / per-turn cap) ──
ok(crossPostDecision({ hop: 0, postCount: 0 }).ok, 'human-initiated turn (hop 0) may post')
ok(!crossPostDecision({ hop: CROSSPOST.maxHop, postCount: 0 }).ok, 'hop limit blocks an agent reached via cross-post (no onward chain)')
ok(!crossPostDecision({ hop: 0, postCount: CROSSPOST.perTurnCap }).ok, 'per-turn post cap blocks runaway posting')
ok(!crossPostDecision({ hop: 0, postCount: 0, disabled: true }).ok, 'kill-switch disables cross-post')
ok(/hop limit/i.test(crossPostDecision({ hop: 5, postCount: 0 }).reason), 'block reason names the cause')

// ── INV-4b: ONE reply back to the sender (2026-12-17) ──
// A lane reached by a cross-post (hop === maxHop) may make exactly ONE post back,
// and only to the terminal that injected it (replyTo). The reply lands on the
// sender at hop 2, so the sender cannot post again: A→B, B→A reply, stop.
const A_ID = 'aaaaaaaa-idA'
const B_ID = 'bbbbbbbb-idB'
const C_ID = 'cccccccc-idC'
ok(crossPostDecision({ hop: 0, postCount: 0, targetId: B_ID, replyTo: null, replyUsed: false }).ok, 'hop 0 may post to any target')
ok(!crossPostDecision({ hop: CROSSPOST.maxHop, postCount: 0, targetId: C_ID, replyTo: B_ID, replyUsed: false }).ok, 'hop 1 to an arbitrary target (not the injector) is refused')
ok(crossPostDecision({ hop: CROSSPOST.maxHop, postCount: 0, targetId: A_ID, replyTo: A_ID, replyUsed: false }).ok, 'hop 1 to the injector is allowed once (the reply back)')
ok(!crossPostDecision({ hop: CROSSPOST.maxHop, postCount: 0, targetId: A_ID, replyTo: A_ID, replyUsed: true }).ok, 'the reply is spent — a second reply to the injector is refused')
ok(!crossPostDecision({ hop: CROSSPOST.maxHop + 1, postCount: 0, targetId: A_ID, replyTo: A_ID, replyUsed: false }).ok, 'hop 2 is refused even to the injector')
ok(!crossPostDecision({ hop: CROSSPOST.maxHop, postCount: CROSSPOST.perTurnCap, targetId: A_ID, replyTo: A_ID, replyUsed: false }).ok, 'per-turn cap still refuses a reply')
ok(!crossPostDecision({ hop: CROSSPOST.maxHop, postCount: 0, targetId: A_ID, replyTo: A_ID, replyUsed: false, disabled: true }).ok, 'kill-switch still refuses a reply')
ok(!crossPostDecision({ hop: CROSSPOST.maxHop, postCount: 0, targetId: A_ID, replyTo: null, replyUsed: false }).ok, 'hop 1 with no recorded injector is refused (fail safe)')



// ── Consent SCOPE: crossPostNeedsCard — the 3 policy rows (2026-07-03) ──
// Spec: docs/specs/2026-07-03-xpost-consent-scope.md. Runs AFTER crossPostDecision;
// decides only whether a human card is still required for an already-permitted post.
// Row 1 — bypassPermissions auto-allows (bypass means bypass), even to a lane the
//         sender did NOT spawn (the 3-stacked-cards bug in a bypass session).
ok(crossPostNeedsCard({ mode: 'bypassPermissions', spawnedByMe: false }) === false, 'ROW1 bypass → no card, even to a non-owned lane')
ok(crossPostNeedsCard({ mode: 'bypassPermissions', spawnedByMe: true }) === false, 'ROW1 bypass → no card (spawned target too)')
// Row 2 — ANY mode: the sender SPAWNED the target → parent→child, no card.
ok(crossPostNeedsCard({ mode: 'default', spawnedByMe: true }) === false, 'ROW2 default + sender spawned target → no card (orchestration)')
ok(crossPostNeedsCard({ mode: 'acceptEdits', spawnedByMe: true }) === false, 'ROW2 acceptEdits + spawned target → no card')
ok(crossPostNeedsCard({ mode: 'plan', spawnedByMe: true }) === false, 'ROW2 plan + spawned target → no card')
// Row 3 — the invariant: a non-bypass post into a lane the sender did NOT spawn
//         STILL raises the human card. A non-owner never posts without a tap, except bypass.
ok(crossPostNeedsCard({ mode: 'default', spawnedByMe: false }) === true, 'ROW3 default + not spawned → card REMAINS (the load-bearing invariant)')
ok(crossPostNeedsCard({ mode: 'acceptEdits', spawnedByMe: false }) === true, 'ROW3 acceptEdits + not spawned → card remains')
ok(crossPostNeedsCard({ mode: 'plan', spawnedByMe: false }) === true, 'ROW3 plan + not spawned → card remains')
// Defensive defaults: an empty call is the safest state (card required).
ok(crossPostNeedsCard() === true, 'no args → card required (fail safe)')
ok(crossPostNeedsCard({}) === true, 'empty object → card required (fail safe)')

// ── Tier C+: spawn gate (loop-breaker / machine cap / plan-tiered dispatch ceiling / per-turn) ──
ok(spawnDecision({ hop: 0, spawnedLive: 0, totalLive: 1, plan: 'free' }).ok, 'human-initiated turn (hop 0) may spawn a lane')
ok(!spawnDecision({ hop: SPAWN.maxHop, spawnedLive: 0, totalLive: 1 }).ok, 'hop limit blocks a spawned/cross-posted lane from spawning onward (no fork bomb)')
ok(!spawnDecision({ hop: 0, spawnedLive: 0, totalLive: SPAWN.machineMax }).ok, 'machine cap blocks opening past the room max')
ok(!spawnDecision({ hop: 0, spawnTimes: Array(SPAWN.perWindowCap).fill(1_000_000), now: 1_000_000, spawnedLive: 0, totalLive: 1 }).ok, 'burst cap blocks runaway spawning when the window is full')
ok(!spawnDecision({ hop: 0, spawnedLive: 0, totalLive: 1, disabled: true }).ok, 'kill-switch disables spawning')
ok(/machine cap/i.test(spawnDecision({ hop: 0, spawnedLive: 0, totalLive: SPAWN.machineMax }).reason), 'machine-cap block reason names it')
ok(/hop|cannot itself open/i.test(spawnDecision({ hop: 5, spawnedLive: 0, totalLive: 1 }).reason), 'hop block reason explains no onward spawn')
// Plan-tiered dispatch ceiling: spawned lanes counted SEPARATELY from human terminals.
ok(maxSpawnedFor('free') === SPAWN.freeMaxSpawned && maxSpawnedFor('plus') === SPAWN.plusMaxSpawned, 'maxSpawnedFor maps plan → ceiling (Free 3 / Plus 6)')
ok(countActiveDispatchedWorkers([
  { spawnedBy: 'main' },
  { spawnedBy: 'flow:1', flowRole: 'conductor' },
  { spawnedBy: 'flow:1', flowRole: 'builder', flowTaskKey: 'a', flowDone: false },
  { spawnedBy: 'flow:1', flowRole: 'reviewer', flowTaskKey: 'review-a', flowDone: true },
]) === 2, 'shared worker count includes active Ensemble/Flow workers but excludes Flow conductors and completed Flow lanes')
ok(countActiveDispatchedWorkers([{ spawnedBy: 'main', workerSettled: true }]) === 0, 'visible settled worker releases its plan worker capacity')
ok(countMachineRuntimeLanes([{ spawnedBy: 'main', workerSettled: true }, { spawnedBy: 'main' }]) === 1, 'visible settled worker releases machine runtime capacity')
ok(countMachineRuntimeLanes([{ workerSettled: true }, { spawnedBy: 'main', workerSettled: true }]) === 1, 'a forged settled flag cannot remove a main terminal from machine capacity')
ok(countActiveDispatchedWorkers([{ spawnedBy: 'main', workerSettled: false }]) === 1, 'direct follow-up reactivation returns a worker to plan capacity')
ok(!activeWorkerCapacityDecision({ spawnedLive: SPAWN.freeMaxSpawned, totalLive: 5, plan: 'free' }).ok, 'shared active-worker authority binds Flow and Ensemble at the Free ceiling')
ok(!activeWorkerCapacityDecision({ spawnedLive: SPAWN.plusMaxSpawned, totalLive: 7, plan: 'plus' }).ok, 'shared active-worker authority binds Flow and Ensemble at the Plus ceiling')
ok(!machineCapacityDecision({ totalLive: SPAWN.machineMax }).ok, 'shared machine authority binds Flow conductors and every other lane opener')
ok(maxSpawnedFor('pro') === SPAWN.freeMaxSpawned && maxSpawnedFor(undefined) === SPAWN.freeMaxSpawned, 'unknown/legacy plan defaults to the Free ceiling (safe)')
ok(spawnDecision({ hop: 0, spawnedLive: SPAWN.freeMaxSpawned - 1, totalLive: 5, plan: 'free' }).ok, 'Free may spawn up to its ceiling')
ok(!spawnDecision({ hop: 0, spawnedLive: SPAWN.freeMaxSpawned, totalLive: 5, plan: 'free' }).ok, 'Free blocked AT its dispatch ceiling (3)')
// Free early access (2026-12-18): Free carries the Plus ceiling. The capped
// behaviour stays covered through explicit limits (the dormant Free cap of 3).
const CAPPED = { freeMaxSpawned: 3 }
ok(SPAWN.freeMaxSpawned === SPAWN.plusMaxSpawned, 'free early access: Free carries the Plus dispatch ceiling')
ok(!/Plus raises it/.test(spawnDecision({ hop: 0, spawnedLive: SPAWN.freeMaxSpawned, totalLive: 7, plan: 'free' }).reason), 'free early access: no Plus upsell when the ceilings match')
ok(spawnDecision({ hop: 0, spawnedLive: CAPPED.freeMaxSpawned, totalLive: 5, plan: 'plus' }, CAPPED).ok, 'Plus may keep spawning where a capped Free is blocked (3 < 6)')
ok(!spawnDecision({ hop: 0, spawnedLive: SPAWN.plusMaxSpawned, totalLive: 7, plan: 'plus' }).ok, 'Plus blocked AT its dispatch ceiling (6)')
ok(/Plus raises it/.test(spawnDecision({ hop: 0, spawnedLive: CAPPED.freeMaxSpawned, totalLive: 5, plan: 'free' }, CAPPED).reason), 'a capped Free ceiling message points to the Plus upgrade')

// ── All-digit refs are refs, not ordinals (2026-07-10) ────────────────────────
// A ref is 8 hex chars; ~2.3% have no letters. `isOrdinalRef` read "33729214" as an
// ordinal and refused it, so those lanes could not be read, posted to, or CLOSED by
// the handle read_terminal prints — they held machine-cap slots until a restart.
const NUMSIBS = [
  { id: '33729214-aaaa-bbbb-cccc-dddddddddddd', ref: '33729214', name: 'Fix: C6 drop control', cmd: 'claude' },
  { id: 'd5a66347-aaaa-bbbb-cccc-dddddddddddd', ref: 'd5a66347', name: 'Audit: Stripe',        cmd: 'claude' },
  { id: '89703643-aaaa-bbbb-cccc-dddddddddddd', ref: '89703643', name: '',                     cmd: 'claude' },
]
ok(resolveSibling(NUMSIBS, '33729214')?.ref === '33729214', 'an all-digit REF resolves (the silting bug)')
ok(resolveSibling(NUMSIBS, '89703643')?.ref === '89703643', 'an all-digit ref with no name still resolves')
ok(resolveSibling(NUMSIBS, 'd5a66347')?.ref === 'd5a66347', 'a ref with letters still resolves')
ok(resolveSibling(NUMSIBS, '33729214-aaaa-bbbb-cccc-dddddddddddd')?.ref === '33729214', 'the full uuid still resolves')
ok(resolveSibling(NUMSIBS, 'Fix: C6 drop control')?.ref === '33729214', 'exact name still resolves')
// The guard must still refuse every POSITIONAL reference it was written to refuse —
// those renumber when a sibling closes, and a stale ordinal re-points at a live lane.
ok(resolveSibling(NUMSIBS, '3') === null, 'a bare ordinal is still refused')
ok(resolveSibling(NUMSIBS, '2') === null, 'a bare ordinal that matches no ref is still refused')
ok(resolveSibling(NUMSIBS, 'terminal 2') === null, '"terminal N" is still refused')
ok(resolveSibling(NUMSIBS, 'Terminal  3') === null, '"Terminal  N" (extra space) is still refused')
ok(resolveSibling(NUMSIBS, 't3') === null, '"tN" is still refused')
ok(resolveSibling(NUMSIBS, '') === null && resolveSibling(NUMSIBS, null) === null, 'empty/null is refused')
ok(resolveSibling([], '33729214') === null, 'no siblings → null, not a throw')

// ── Closable-lane hint (2026-07-10) — a refusal that says "close one" without saying
// WHICH one sends the caller hunting; rooms silt up with finished lanes. Only the
// caller's OWN idle lanes are suggested: close_terminal refuses the rest, and naming
// a sibling's lane is how an agent kills someone else's work.
const ROSTER = [
  { ref: 'aaaa1111', name: 'done A',  spawnedBy: 'me',  busy: false },
  { ref: 'bbbb2222', name: 'busy B',  spawnedBy: 'me',  busy: true  },
  { ref: 'cccc3333', name: 'sibling', spawnedBy: 'you', busy: false },
  { ref: 'dddd4444',                  spawnedBy: 'me',  busy: false },
]
ok(closeLaneDecision({ callerId: 'me', spawnedBy: 'me', busy: false }).ok, 'owner may close its idle worker')
ok(closeLaneDecision({ callerId: 'me', spawnedBy: 'me', busy: true }).reason === 'busy', 'owner cannot close a worker mid-turn')
ok(closeLaneDecision({ callerId: 'me', spawnedBy: 'you', busy: false }).reason === 'not-owner', 'non-owner cannot close an idle sibling')
ok(!closeLaneDecision({}).ok, 'missing ownership metadata fails closed')
ok(closableLanes('me', ROSTER).map((l) => l.ref).join(',') === 'aaaa1111,dddd4444', "only the caller's own IDLE lanes are closable")
ok(closableLanes('me', ROSTER).every((l) => l.spawnedBy === 'me'), "never suggests a sibling's lane")
ok(closableLanes('me', ROSTER).every((l) => !l.busy), 'never suggests a lane that is mid-turn')
ok(closableLanes('me', []).length === 0 && closableLanes('me', null).length === 0, 'empty/garbage roster is empty, not a throw')
const hint = formatClosableHint('me', ROSTER)
ok(/2 finished lanes/.test(hint), 'hint counts only the closable ones')
ok(hint.includes('aaaa1111') && hint.includes('"done A"'), 'hint names the lane and its label')
ok(!hint.includes('cccc3333') && !hint.includes('bbbb2222'), "hint excludes siblings and busy lanes")
ok(/Ensemble/.test(hint) && /X/.test(hint) && !/close_terminal/.test(hint), 'capacity hint preserves finished lanes and points the person to the Ensemble X')
ok(formatClosableHint('me', [{ ref: 'x', spawnedBy: 'you', busy: false }]) === '', 'no closable lanes → empty string, never a dangling sentence')
ok(formatClosableHint('nobody', ROSTER) === '', 'a caller with no spawned lanes gets no hint')
const manyLanes = Array.from({ length: CLOSABLE_HINT_MAX + 3 }, (_, i) => ({ ref: `r${i}`, spawnedBy: 'me', busy: false }))
const bigHint = formatClosableHint('me', manyLanes)
ok(/\(\+3 more\)/.test(bigHint), 'a long list is capped and says how many it hid')
ok((bigHint.match(/\br\d+\b/g) || []).length === CLOSABLE_HINT_MAX, `the cap truncates to exactly ${CLOSABLE_HINT_MAX} refs`)
ok(/9 finished lanes/.test(bigHint), 'the count is the TRUE total, not the truncated one')
// ── Main-conductor / Ensemble-worker semantics (2026-07-15) ──
// Conductors are independent main terminals at hop 0. Every spawn_terminal child
// is a worker at hop 1 and may NEVER spawn onward.
ok(SPAWN.maxHop === 1, 'spawn depth is exactly one worker tier')
ok(!spawnDecision({ hop: 1, spawnedLive: 0, totalLive: 1, plan: 'plus' }).ok, 'hop-1 Ensemble worker can NEVER spawn onward')
ok(!spawnDecision({ hop: 2, spawnedLive: 0, totalLive: 1, plan: 'plus' }).ok, 'hop-2 legacy worker remains blocked')
ok(!spawnDecision({ hop: 3, spawnedLive: 0, totalLive: 1, plan: 'plus' }).ok, 'hop beyond the bound stays blocked (no wraparound)')
ok(!spawnDecision({ hop: 0, spawnedLive: 0, totalLive: SPAWN.machineMax, plan: 'plus' }).ok, 'machine cap binds main conductors')
ok(!spawnDecision({ hop: 0, spawnedLive: SPAWN.plusMaxSpawned, totalLive: 7, plan: 'plus' }).ok, 'plan dispatch ceiling binds main conductors')
ok(!spawnDecision({ hop: 0, spawnTimes: Array(SPAWN.perWindowCap).fill(2_000_000), now: 2_000_000, spawnedLive: 0, totalLive: 1, plan: 'plus' }).ok, 'burst window binds main conductors')
ok(!spawnDecision({ hop: 1, spawnedLive: 0, totalLive: 1, disabled: true }).ok, 'kill-switch binds at every hop')
ok(SPAWN.perWindowCap === SPAWN.plusMaxSpawned, 'burst window matches the Plus dispatch ceiling — one wave can open a full crew')
// Human terminals do NOT eat the dispatch budget: many human lanes, zero spawned → still allowed.
ok(spawnDecision({ hop: 0, spawnedLive: 0, totalLive: SPAWN.machineMax - 1, plan: 'free' }).ok, 'human terminals fill the room but a first dispatch (spawnedLive 0) is still allowed under machineMax')

// ── Sliding-window burst breaker (replenishes on wall-clock, NOT on a human turn) ──
// The bug this fixes: an UNATTENDED conductor (woken by Monitor/task notifications,
// never through the code-turn reset) spent its 4 spawns and could NEVER spawn again
// until a person typed. The window replenishes as it slides forward instead.
const NOW = 1_000_000_000_000
const W = SPAWN.windowMs
// recentSpawnCount: pure window count. Strictly-older-than-window entries have fallen out.
ok(recentSpawnCount([NOW - 1000, NOW - 2000, NOW - 3000], NOW) === 3, 'recentSpawnCount counts spawns still inside the window')
ok(recentSpawnCount([NOW - W - 1, NOW - W - 2], NOW) === 0, 'recentSpawnCount excludes spawns older than the window (replenished)')
ok(recentSpawnCount([NOW - W, NOW - W], NOW) === 0, 'a spawn exactly windowMs old has just left the window (boundary excluded)')
ok(recentSpawnCount([], NOW) === 0 && recentSpawnCount(null, NOW) === 0, 'empty/null spawnTimes is 0 (fail safe)')
ok(recentSpawnCount([NaN, undefined, NOW - 100], NOW) === 1, 'non-finite timestamps are ignored defensively')
// spawnDecision honours the window:
ok(!spawnDecision({ hop: 0, spawnTimes: Array.from({ length: SPAWN.perWindowCap }, (_, i) => NOW - 10 * (i + 1)), now: NOW, spawnedLive: 0, totalLive: 1 }).ok, 'a full window of spawns blocks the next one (burst breaker holds)')
ok(spawnDecision({ hop: 0, spawnTimes: Array.from({ length: SPAWN.perWindowCap }, (_, i) => NOW - W - (i + 1)), now: NOW, spawnedLive: 0, totalLive: 1 }).ok, 'a full window that has all slid out → budget REPLENISHED, spawn allowed (the unattended-cascade fix)')
ok(spawnDecision({ hop: 0, spawnTimes: [NOW - 10, NOW - 20, NOW - 30, NOW - W - 1], now: NOW, spawnedLive: 0, totalLive: 1 }).ok, 'three inside the window + one aged-out → only 3 count, still under the cap')
ok(spawnDecision({ hop: 0, spawnTimes: [], now: NOW, spawnedLive: 0, totalLive: 1 }).ok, 'no prior spawns this window → allowed')
ok(/replenish|window|person types/i.test(spawnDecision({ hop: 0, spawnTimes: Array(SPAWN.perWindowCap).fill(NOW), now: NOW, spawnedLive: 0, totalLive: 1 }).reason), 'burst-block reason explains it replenishes on the window / a human turn')
// The dispatch ceiling + machine cap still take precedence over the burst window.
ok(/machine cap/i.test(spawnDecision({ hop: 0, spawnTimes: [NOW, NOW, NOW, NOW], now: NOW, spawnedLive: 0, totalLive: SPAWN.machineMax }).reason), 'machine cap is checked before the burst window')

// ── Tier 1 cross-ROOM peek: formatPairRoster + CROSSROOM bounds ──
// Spec: docs/specs/2026-06-30-cross-room-ensemble.md
ok(formatPairRoster([], { thisRoom: 'AAAAA' }).includes('No other sessions'), 'empty pair roster message')
ok(formatPairRoster(null, { thisRoom: 'AAAAA' }).includes('No other sessions'), 'null rooms is safe')
const proster = formatPairRoster([{ code: 'BBBBB', name: 'API work' }, { code: 'CCCCC', name: null }], { thisRoom: 'AAAAA' })
ok(proster.includes('BBBBB') && proster.includes('"API work"'), 'pair roster lists a named room')
ok(proster.includes('CCCCC'), 'pair roster lists an unnamed room by code')
ok(!formatPairRoster([{ code: 'AAAAA', name: 'self' }, { code: 'BBBBB' }], { thisRoom: 'AAAAA' }).includes('self'), 'the asking room excludes itself from its own roster')
ok(formatPairRoster([{ code: 'BBBBB' }, { code: 'BBBBB' }], { thisRoom: 'AAAAA' }).split('BBBBB').length === 2, 'duplicate room codes are de-duped')
ok(formatPairRoster(null, { error: 'Cross-session reach is turned off on this bridge.' }).includes('turned off'), 'an upstream error passes through verbatim')
ok(CROSSROOM.peekPerTurnCap > 0 && CROSSROOM.peekPerTurnCap < PEEK.perTurnCap, 'cross-room per-turn cap is positive and tighter than the in-room read cap')

// ── Tier 2 cross-MACHINE peek: pairKeyFor + pairTopic + host rendering ──
// Spec: docs/specs/2026-06-30-cross-room-pair-bus.md
const ka = pairKeyFor('AAA', 'BBB')
ok(ka === pairKeyFor('BBB', 'AAA'), 'pairKeyFor is order-independent (both Macs derive the same key)')
ok(ka === 'aaa.bbb', 'pairKeyFor lowercases + sorts + dot-joins')
ok(pairKeyFor('SAME', 'SAME') === null, 'a self-only pair (identical uuids) has no cross-machine partner → null key')
ok(pairKeyFor('', 'BBB') === null && pairKeyFor('AAA', null) === null, 'a missing participant → null key (no bus)')
ok(pairTopic(ka) === 'tppair:aaa.bbb', 'pairTopic prefixes the channel namespace')
ok(pairTopic(null) === null, 'no key → no topic')
const remoteRoster = formatPairRoster([{ code: 'BBBBB', name: 'API', host: 'conrad-mac' }, { code: 'CCCCC', name: 'local one' }], { thisRoom: 'AAAAA' })
ok(remoteRoster.includes('BBBBB') && remoteRoster.includes('on conrad-mac'), 'a cross-machine room shows its host')
ok(/CCCCC(?!.*on )/.test(remoteRoster.split('\n').find((l) => l.includes('CCCCC'))), 'a same-machine room shows no host suffix')
ok(formatPairRoster([{ code: 'DDDDD', name: 'offline peer', online: false }], { thisRoom: 'AAAAA' }).includes('partner bridge offline'), 'an authorized paired room remains visible while its host bridge is offline')

// ── Tier 3 cross-ROOM post gate (tighter than in-room): roomHop / cap / kill-switch ──
ok(crossRoomPostDecision({ roomHop: 0, postCount: 0 }).ok, 'human-initiated turn (roomHop 0) may post across rooms')
ok(!crossRoomPostDecision({ roomHop: CROSSROOM_POST.maxRoomHop, postCount: 0 }).ok, 'roomHop limit blocks a room reached via cross-room post from posting onward')
ok(!crossRoomPostDecision({ roomHop: 0, postCount: CROSSROOM_POST.crossRoomPostCap }).ok, 'per-turn cross-room post cap blocks runaway cross-room posting')
ok(!crossRoomPostDecision({ roomHop: 0, postCount: 0, disabled: true }).ok, 'TP_PAIRBUS_OFF disables cross-room posting')
ok(CROSSROOM_POST.crossRoomPostCap <= CROSSPOST.perTurnCap, 'cross-room post cap is no looser than the in-room cross-terminal cap (it spends tokens elsewhere)')
ok(/hop limit/i.test(crossRoomPostDecision({ roomHop: 9, postCount: 0 }).reason), 'cross-room block reason names the cause')

// ── formatRoomNow: the per-turn ROOM NOW reminder tail ──
ok(formatRoomNow({ selfId: 'me', sessions: new Map(), terms: new Map() }) === null, 'empty room + no worktrees → null (no tail at all)')
const rnSessions = new Map([
  ['me', { cmd: 'claude', log: [{ kind: 'you', by: 'a', text: 'mine' }] }],
  ['sibA1234567', { cmd: 'claude', log: [{ kind: 'assistant', blocks: [{ type: 'text', text: 'refactoring useSession' }] }] }],
])
const rnTerms = new Map([['ptyB7654321', { cmd: 'bash', buf: '$ npm test\nPASS\n' }]])
const rn = formatRoomNow({ selfId: 'me', sessions: rnSessions, terms: rnTerms, names: { sibA1234567: 'Pivot' }, worktrees: ['/repo  abc123 [main]', '/repo-wt-x  def456 [feat/x]'] })
ok(rn.startsWith('ROOM NOW'), 'snapshot carries the ROOM NOW header')
ok(!rn.includes('mine'), 'self lane excluded from the snapshot')
ok(rn.includes('"Pivot"') && rn.includes('refactoring useSession'), 'sibling agent shows name + last activity')
ok(rn.includes('PASS'), 'sibling shell shows last output line')
ok(rn.includes('feat/x') && /worktree/i.test(rn), 'active worktrees listed with the take-your-own rule')
const rnWtOnly = formatRoomNow({ selfId: 'me', sessions: new Map(), terms: new Map(), worktrees: ['/repo  abc [main]'] })
ok(rnWtOnly !== null && /worktree/i.test(rnWtOnly), 'worktrees alone still produce a snapshot')
const manySessions = new Map([['me', { cmd: 'claude', log: [] }]])
for (let i = 0; i < ROOMNOW.laneCap + 3; i++) manySessions.set(`lane${i}00000000`, { cmd: 'claude', log: [] })
const rnMany = formatRoomNow({ selfId: 'me', sessions: manySessions, terms: new Map() })
ok(rnMany.split('\n').filter(l => l.startsWith('- ')).length === ROOMNOW.laneCap + 1, 'lane list capped, overflow noted on one line')
ok(rnMany.includes('+3 more'), 'overflow line counts the hidden lanes')
const rnManyWt = formatRoomNow({ selfId: 'me', sessions: new Map(), terms: new Map(), worktrees: Array.from({ length: ROOMNOW.wtCap + 7 }, (_, i) => `/repo-wt-${i}  abc [feat/${i}]`) })
ok(rnManyWt.includes('+7 more'), 'worktree list capped with an overflow line, never silently truncated')

// ── Previewed Dispatch: immutable authority + stale/cap/replay denial ──
const dispatchArgs = { name: 'API review', task: 'Review the API boundary and report findings.', runtime: 'codex', model: 'gpt-5.6-terra', provider: 'openai', mode: 'default', sliceType: 'review' }
const dispatchContext = { runtime: 'claude', mode: 'default', hop: 0, spawnTimes: [NOW - 1000], now: NOW, spawnedLive: 1, totalLive: 4, plan: 'plus', providerName: 'OpenAI', resolvedModel: 'gpt-5.6-terra', disabled: false }
const dispatchAuthority = { initiatorTerminalId: 'terminal-a', roomCode: 'abcde', bridgeAuthorityId: 'bridge-a', localAuthorityId: 'terminal-a' }
const dispatchPreview = buildDispatchPreview({ args: dispatchArgs, ...dispatchAuthority, context: dispatchContext })
ok(dispatchPreview.fingerprint.length === 64, 'dispatch preview carries a SHA-256 immutable fingerprint')
ok(dispatchPreview.packages[0].task.includes('API boundary'), 'dispatch preview shows the explicit work package')
ok(dispatchPreview.runtime.band.includes('task-dependent'), 'runtime band is honest about task-dependent completion')
ok(/worktree/i.test(dispatchPreview.worktree) && /local/i.test(dispatchPreview.runtime.execution), 'automatic worktree + local execution consequences are explicit')
ok(dispatchPreview.caps.plan.name === 'plus' && dispatchPreview.caps.plan.price === '€5/mo' && dispatchPreview.caps.plan.limit === 6, 'Plus €5 / 6-lane source is visible')
ok(dispatchPreview.caps.width.requested === 1 && dispatchPreview.caps.machine.limit === SPAWN.machineMax && dispatchPreview.caps.burst.used === 1, 'effective width/machine/burst snapshot is exact')
const waveDispatchArgs = { ...dispatchArgs, cascade: { cascadeId: 'cascade-1', taskKey: 'api', waveId: 'wave-1', dependencyKeys: ['schema'], expectedTaskKeys: ['api', 'ui'], wakePolicy: 'wave' } }
const wavePreview = buildDispatchPreview({ args: waveDispatchArgs, ...dispatchAuthority, context: dispatchContext })
ok(wavePreview.fingerprint !== dispatchPreview.fingerprint, 'bounded Cascade handback metadata is part of the immutable dispatch authority')
assert.throws(() => normalizeDispatchArgs({ ...dispatchArgs, cascade: { ...waveDispatchArgs.cascade, expectedTaskKeys: [] } }), /Cascade/, 'invalid wave barriers fail before a lane reservation')
const approved = authorizeDispatchApproval({ preview: dispatchPreview, approvedFingerprint: dispatchPreview.fingerprint, args: dispatchArgs, ...dispatchAuthority, context: dispatchContext })
ok(approved.ok, 'exact current preview approval authorizes one dispatch')
const direct = authorizeDirectDispatch({ preview: dispatchPreview, args: dispatchArgs, ...dispatchAuthority, context: dispatchContext })
ok(direct.ok, 'exact current preview authorizes a direct autonomous worker dispatch')
const codexReviewArgs = { ...dispatchArgs, mode: 'review' }
const codexReviewPreview = buildDispatchPreview({ args: codexReviewArgs, ...dispatchAuthority, context: dispatchContext })
ok(codexReviewPreview.permissions.mode === 'review' && /Read-only inspection/.test(codexReviewPreview.permissions.consequence), 'Codex internal review mode survives the immutable dispatch preview')
ok(authorizeDirectDispatch({ preview: codexReviewPreview, args: codexReviewArgs, ...dispatchAuthority, context: dispatchContext }).ok, 'Codex review worker authorizes through the same direct-dispatch boundary')
const hermesDispatchArgs = { ...dispatchArgs, runtime: 'hermes', model: 'nous:z-ai/glm-5.2', provider: undefined }
const hermesDispatchPreview = buildDispatchPreview({ args: hermesDispatchArgs, ...dispatchAuthority, context: { ...dispatchContext, providerName: undefined, resolvedModel: hermesDispatchArgs.model } })
ok(hermesDispatchPreview.runtime.name === 'hermes' && hermesDispatchPreview.runtime.provider === 'Hermes ACP profile' && hermesDispatchPreview.runtime.model === hermesDispatchArgs.model, 'Hermes ACP dispatch preview preserves the universal opener route')
ok(authorizeDirectDispatch({ preview: hermesDispatchPreview, args: hermesDispatchArgs, ...dispatchAuthority, context: { ...dispatchContext, providerName: undefined, resolvedModel: hermesDispatchArgs.model } }).ok, 'Hermes ACP route passes the same immutable direct-dispatch boundary')
let canceledSpawnCount = 0
const canceled = authorizeDispatchApproval({ preview: dispatchPreview, approvedFingerprint: dispatchPreview.fingerprint, args: dispatchArgs, ...dispatchAuthority, context: dispatchContext, decision: 'deny' })
if (canceled.ok) canceledSpawnCount++
ok(canceled.code === 'dispatch_canceled' && canceledSpawnCount === 0, 'cancel/deny authorizes zero spawns')

for (const [field, value] of Object.entries({ task: 'Changed task', model: 'gpt-5.4-mini', provider: 'other-provider', runtime: 'claude', mode: 'bypassPermissions', sliceType: 'fix' })) {
  const changed = authorizeDispatchApproval({ preview: dispatchPreview, approvedFingerprint: dispatchPreview.fingerprint, args: { ...dispatchArgs, [field]: value }, ...dispatchAuthority, context: dispatchContext })
  ok(!changed.ok && changed.code === 'stale_dispatch', `${field} mutation invalidates approval`)
}
for (const [field, value] of Object.entries({ initiatorTerminalId: 'terminal-b', roomCode: 'vwxyz', bridgeAuthorityId: 'bridge-b', localAuthorityId: 'terminal-b' })) {
  const changedAuthority = { ...dispatchAuthority, [field]: value }
  const changed = authorizeDispatchApproval({ preview: dispatchPreview, approvedFingerprint: dispatchPreview.fingerprint, args: dispatchArgs, ...changedAuthority, context: dispatchContext })
  ok(!changed.ok && changed.code === 'stale_dispatch', `wrong ${field} invalidates approval`)
}
ok(authorizeDispatchApproval({ preview: dispatchPreview, approvedFingerprint: '0'.repeat(64), args: dispatchArgs, ...dispatchAuthority, context: dispatchContext }).code === 'approval_mismatch', 'changed approval receipt conflicts safely')
ok(authorizeDispatchApproval({ preview: dispatchPreview, approvedFingerprint: dispatchPreview.fingerprint, args: dispatchArgs, ...dispatchAuthority, context: dispatchContext, consumed: true, permissionId: 'p1', consumedPermissionId: 'p1' }).code === 'idempotent_replay', 'exact duplicate receipt is safe and spawns nothing')
ok(authorizeDispatchApproval({ preview: dispatchPreview, approvedFingerprint: dispatchPreview.fingerprint, args: dispatchArgs, ...dispatchAuthority, context: dispatchContext, consumed: true, permissionId: 'p2', consumedPermissionId: 'p1' }).code === 'approval_replayed', 'changed/replayed receipt is rejected')
ok(authorizeDispatchApproval({ preview: dispatchPreview, approvedFingerprint: dispatchPreview.fingerprint, args: dispatchArgs, ...dispatchAuthority, context: { ...dispatchContext, spawnedLive: 2 } }).code === 'stale_dispatch', 'stale cap snapshot invalidates approval')
ok(authorizeDirectDispatch({ preview: dispatchPreview, args: dispatchArgs, ...dispatchAuthority, context: { ...dispatchContext, spawnedLive: 2 } }).code === 'stale_dispatch', 'stale cap snapshot invalidates direct dispatch')
for (const deniedContext of [
  { ...dispatchContext, disabled: true },
  { ...dispatchContext, hop: SPAWN.maxHop },
  { ...dispatchContext, totalLive: SPAWN.machineMax },
  { ...dispatchContext, spawnedLive: SPAWN.plusMaxSpawned },
  { ...dispatchContext, spawnTimes: Array(SPAWN.perWindowCap).fill(NOW) },
]) {
  const p = buildDispatchPreview({ args: dispatchArgs, ...dispatchAuthority, context: deniedContext })
  ok(authorizeDispatchApproval({ preview: p, approvedFingerprint: p.fingerprint, args: dispatchArgs, ...dispatchAuthority, context: deniedContext }).code === 'cap_denied', 'every current cap denial blocks execution after preview')
}
const secretPreview = buildDispatchPreview({ args: { ...dispatchArgs, task: 'Read /tmp/private and use sk-secretvalue123' }, ...dispatchAuthority, context: dispatchContext })
ok(!JSON.stringify(secretPreview).includes('/tmp/private') && !JSON.stringify(secretPreview).includes('sk-secretvalue123'), 'preview never leaks host paths or provider credentials')
ok(JSON.stringify(dispatchCapSnapshot(dispatchContext)).includes('€5/mo'), 'cap snapshot exposes plan source without a credit balance')

const durableItem = {
  id: 'control-1', session_code: 'ABCDE', item_kind: 'approval', action_kind: 'dispatch', status: 'resolved',
  resolution_code: 'approved', resolution_policy: 'either_member', required_actor_id: null, resolved_by: 'human-a',
  bridge_authority_id: 'bridge-a', local_authority_id: 'terminal-a',
  request_context: { action: `Dispatch fp:${dispatchPreview.fingerprint}` },
  resolution_payload: { decision: 'allow', dispatch_fingerprint: dispatchPreview.fingerprint },
}
const durableEvents = [
  { item_id: 'control-1', event_type: 'resolved', actor_id: 'human-a', payload: { resolution_code: 'approved', resolution_payload: { dispatch_fingerprint: dispatchPreview.fingerprint } } },
  { item_id: 'control-1', event_type: 'delivery_attempted', actor_id: 'human-a', correlation_key: 'delivery:control-1', payload: { data: { dispatch_fingerprint: dispatchPreview.fingerprint } } },
]
const durableExpected = { controlItemId: 'control-1', roomCode: 'ABCDE', bridgeAuthorityId: 'bridge-a', localAuthorityId: 'terminal-a', fingerprint: dispatchPreview.fingerprint }
ok(verifyDurableDispatchAuthority({ item: durableItem, events: durableEvents, expected: durableExpected }).humanActorId === 'human-a', 'authenticated durable rows bind the real human winner')
const durableAttacks = [
  [{ ...durableItem, session_code: 'OTHER' }, durableEvents, 'wrong room'],
  [{ ...durableItem, bridge_authority_id: 'bridge-b' }, durableEvents, 'wrong bridge'],
  [{ ...durableItem, local_authority_id: 'terminal-b' }, durableEvents, 'wrong local authority'],
  [{ ...durableItem, resolution_payload: { dispatch_fingerprint: 'b'.repeat(64) } }, durableEvents, 'changed resolution fingerprint'],
  [durableItem, durableEvents.map((event) => event.event_type === 'delivery_attempted' ? { ...event, actor_id: 'human-b' } : event), 'cross-actor delivery'],
  [durableItem, [...durableEvents, { item_id: 'control-1', event_type: 'delivered', actor_id: 'human-a' }], 'replayed/final delivery'],
  [durableItem, durableEvents.filter((event) => event.event_type !== 'delivery_attempted'), 'public broadcast without durable attempt'],
]
for (const [item, events, label] of durableAttacks) ok(!verifyDurableDispatchAuthority({ item, events, expected: durableExpected }).ok, `${label} cannot authorize a spawn`)


// ── history:"conversation" (peer self across a runtime switch) ──
{
  const ev = [
    { kind: 'you', by: 'Maks', text: 'heist switchagents', seq: 1, cid: 'u1' },
    { kind: 'assistant', blocks: [{ type: 'thinking', text: 'secret' }, { type: 'tool_use', name: 'Bash' }], seq: 2 },
    { kind: 'tool_result', content: 'x'.repeat(5000), seq: 3 },
    { kind: 'assistant', cid: 's1', blocks: [{ type: 'text', text: 'partial' }] },
    { kind: 'assistant', replacesCid: 's1', cid: 'a4', blocks: [{ type: 'text', text: 'Line one\nLine two' }], seq: 4 },
    { kind: 'control', text: 'switched model → opus[1m]', seq: 5 },
    { kind: 'control', text: 'mode → plan', seq: 6 },
    { kind: 'chat', text: 'room chatter', seq: 7 },
  ]
  const rows = conversationRows(ev)
  ok(rows.length === 3, 'conversation keeps person, assistant text and switch markers only')
  ok(!rows.some((r) => /secret|partial|chatter|xxxx/.test(r.text)), 'thinking, tool output, superseded stream and chat are omitted')
  ok(rows[1].text === 'Line one\nLine two', 'assistant text keeps its line breaks')
  const out = formatConversation({ title: 'Terminal t1', rows })
  ok(out.indexOf('#1 Maks: heist switchagents') < out.indexOf('#4 assistant'), 'printed oldest first with seq')
  ok(out.includes('— switched model → opus[1m] —'), 'runtime/model switch is marked')
  ok(out.includes('[Complete: nothing older'), 'complete history says so')
  ok(formatConversation({ title: 'T', rows: [] }).includes('(no conversation yet)'), 'empty lane is explicit')

  const many = Array.from({ length: 30 }, (_, i) => ({ seq: i + 1, who: i % 2 ? 'assistant' : 'Maks', text: `m${i + 1} ` + 'y'.repeat(900) }))
  const clipped = formatConversation({ title: 'T', rows: many, budget: 5000 })
  ok(clipped.includes('#30 ') && !clipped.includes('#1 Maks'), 'budget keeps the newest messages')
  const cur = Number(clipped.match(/before (\d+)/)?.[1])
  ok(cur > 1 && clipped.includes(`#${cur} `), 'cursor points at the oldest message shown')
  ok(formatConversation({ title: 'T', rows: [{ seq: 1, who: 'a', text: 'z'.repeat(CONVERSATION.messageCap + 50) }] }).includes('…'), 'one huge message is capped')

  // Archive paging: readConversationHistory walks backward and tops up from the live log.
  const archive = Array.from({ length: 1000 }, (_, i) => (i % 2
    ? { kind: 'assistant', blocks: [{ type: 'text', text: `reply ${i + 1}` }], seq: i + 1 }
    : { kind: 'you', by: 'Maks', text: `ask ${i + 1}`, seq: i + 1 }))
  let calls = 0
  const readPage = (before, limit) => {
    calls++
    const older = archive.filter((e) => before == null || e.seq < before)
    const events = older.slice(-limit)
    return { events, hasMore: older.length > events.length }
  }
  const live = [{ kind: 'you', by: 'Maks', text: 'not yet archived', seq: 1001 }]
  const full = readConversationHistory({ readPage, targetLog: archive.slice(-50).concat(live), title: 'Terminal self' })
  ok(full.includes('#1 Maks: ask 1') && full.includes('#1001 Maks: not yet archived'), 'one call spans the archive floor through unflushed live turns')
  ok(calls === 3, 'pages backward only until the archive floor (1000 events / 400 per page)')
  ok((full.match(/#1000 /g) || []).length === 1, 'live log overlap is not duplicated')
  const older = readConversationHistory({ readPage, targetLog: live, before: 11, title: 'T' })
  ok(older.includes('#10 ') && !older.includes('#11 ') && !older.includes('not yet archived'), 'before cursor returns strictly older messages')
  const noArchive = readConversationHistory({ readPage: () => ({ events: [], hasMore: false }), targetLog: archive.slice(0, 4), title: 'T' })
  ok(noArchive.includes('#1 Maks: ask 1') && noArchive.includes('#4 assistant'), 'falls back to the in-memory log without an archive')
}

// ── include: reasoning + actions, on request only ──
{
  const ev = [
    { kind: 'you', by: 'Maks', text: 'fix the test', seq: 1 },
    { kind: 'assistant', seq: 2, blocks: [
      { type: 'thinking', text: `Maybe the cache is stale.\nAPI_KEY=${'abcd' + '1234efgh'}` },
      { type: 'text', text: 'Looking at the cart.' },
      { type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: '/Users/x/repo/src/cart.ts' } },
      { type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'cd /Users/x/repo && npm test' } },
      { type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: '/Users/x/repo/src/other.ts' } },
      { type: 'tool_use', id: 'b2', name: 'Bash', input: { command: `curl -H "Authorization: Bearer ${'abcdef' + 'ghijkl'}" https://x.test` } },
      { type: 'tool_use', id: 'm1', name: 'MultiEdit', input: { edits: [{ file_path: '/Users/x/repo/a.js' }, { path: '/Users/x/repo/b.js' }] } },
    ] },
    { kind: 'tool_result', toolUseId: 'e1', isError: false, content: [{ type: 'text', text: 'SUCCESS OUTPUT' }], seq: 3 },
    { kind: 'tool_result', toolUseId: 'b1', isError: true, content: [{ type: 'text', text: 'Exit code 1\n\n3 tests failed\nlong tail' }], seq: 4 },
    { kind: 'tool_result', toolUseId: 'b2', isError: false, content: 'ok', seq: 5 },
    { kind: 'tool_result', toolUseId: 'm1', isError: false, content: 'ok', seq: 6 },
  ]
  const read = (include, extra = {}) => readConversationHistory({ readPage: () => ({ events: ev, hasMore: false }), targetLog: [], title: 'T', include, cwd: '/Users/x/repo', ...extra })
  ok(!/cache is stale|npm test/.test(read([])), 'reasoning and actions stay out unless asked for')
  const acts = read(['actions'])
  ok(acts.includes('assistant action: edited: src/cart.ts') && acts.includes('edited: a.js, b.js'), 'edits list files relative to the lane folder')
  ok(acts.includes('ran: npm test (FAILED: Exit code 1: 3 tests failed)'), 'a failed command says why')
  ok(!/other\.ts|SUCCESS OUTPUT|long tail|cache is stale/.test(acts), 'reads, successful output and reasoning are not in the action log')
  ok(!acts.includes('abcdefghijkl') && acts.includes('may contain a secret'), 'a command holding a secret is hidden')
  const why = read(['reasoning'])
  ok(why.includes('assistant reasoning (unverified): Maybe the cache is stale.') && !why.includes('abcd1234efgh'), 'reasoning is labelled unverified and secret lines are hidden')
  ok(why.indexOf('cache is stale') < why.indexOf('Looking at the cart'), 'reasoning precedes the reply it led to')
  const review = conversationIncludesFor(['reasoning', 'actions'], { reviewer: true })
  ok(review.withheld && review.include.join() === 'actions', 'a review lane never gets reasoning')
  ok(read(review.include, { withheld: review.withheld }).includes('withheld from review lanes'), 'a review lane is told reasoning was withheld')
  ok(conversationIncludesFor(['bogus', 'reasoning']).include.join() === 'reasoning' && conversationIncludesFor().include.length === 0, 'unknown includes are dropped')

  // The cursor is an event number, so an event's rows must never be split across pages.
  const multi = Array.from({ length: 40 }, (_, i) => ({ kind: 'assistant', seq: i + 1, blocks: [{ type: 'thinking', text: `t${i + 1}. ` + 'q'.repeat(2500) }, { type: 'text', text: `r${i + 1}. ` + 'w'.repeat(1500) }] }))
  const pageOf = (before) => ({ events: multi.filter((e) => before == null || e.seq < before), hasMore: false })
  const seen = []
  for (let before, i = 0; i < 20; i++) {
    const t = readConversationHistory({ readPage: pageOf, targetLog: [], title: 'T', include: ['reasoning'], before })
    seen.push(...[...t.matchAll(/(?:: )([tr]\d+)\. /g)].map((m) => m[1]))
    before = Number(t.match(/include \["reasoning"\], and before (\d+)/)?.[1])
    if (!before) break
  }
  ok(seen.length === 80 && new Set(seen).size === 80, 'paging with includes returns every row exactly once')
}

if (fails) { console.error(`\n${fails} cross-terminal check(s) failed`); process.exit(1) }
console.log('\nall cross-terminal checks passed')
