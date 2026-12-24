import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { THINKPOOL_CAPABILITY_ROUTES, buildTerminalRolePrompt, buildThinkPoolTurnGuidance, createRoomContextSelector, CODEX_THINKPOOL_FIRST_TURN_PREAMBLE, THINKPOOL_AGENT_CONTRACT, THINKPOOL_ATTACHED_IMAGE_RULE, THINKPOOL_CASCADE_RULE, THINKPOOL_DESIGN_DELIVERY_RULE, THINKPOOL_DESIGN_INTERACTION_RULE, THINKPOOL_PROMPT_BUNDLE, THINKPOOL_REMOTE_ARTIFACT_ACCESS_RULE, THINKPOOL_REMOTE_DELIVERY_RULES, THINKPOOL_ROUTED_TOOLS, THINKPOOL_RUNTIME_AUTHORITY_RULE, THINKPOOL_RUNTIME_SALIENCE_REMINDER, THINKPOOL_RUNTIME_TURN_REMINDER, THINKPOOL_TURN_SCOPE_RULE, THINKPOOL_WORKER_COMPLETION_REMINDER, THINKPOOL_WRITING_STYLE_RULE, HERMES_VISIBLE_WORKER_FALLBACK_RULE, normalizeThinkPoolTurnCause, prependAttachedImageGuidance, usesFullThinkPoolReminder } from './thinkpool-room-prompt.mjs'

test('terminal role preambles distinguish top-level, spawned, leaf, and Side sessions', () => {
  const top = buildTerminalRolePrompt()
  assert.match(top, /independent TOP-LEVEL thinkpool terminal/)
  assert.match(top, /uses open_main_terminal — never spawn_terminal/)
  assert.match(top, /even for ordinary work or a handoff/)
  assert.match(top, /new or separate terminal, main-terminal routing wins/)
  assert.doesNotMatch(top, /LEAF SUB-TERMINAL/)

  const spawned = buildTerminalRolePrompt({ spawnedBy: 'parent-12345678', spawnDepth: 1 })
  assert.match(spawned, /SPAWNED WORKER SUB-TERMINAL at depth 1/)
  assert.match(spawned, /parent terminal parent-1/)
  assert.match(spawned, /not an independent top-level terminal or a Cascade conductor/i)
  assert.match(spawned, /parent must use open_main_terminal/)

  const conductor = buildTerminalRolePrompt({ spawnDepth: 0, cascadeRole: 'conductor' })
  assert.match(conductor, /independent MAIN CASCADE CONDUCTOR TERMINAL/)
  assert.match(conductor, /not an Ensemble child/)
  assert.match(conductor, /Open only worker SUB-TERMINALS with spawn_terminal/)
  assert.match(conductor, /leave.*open.*person.*X/i)
  assert.doesNotMatch(conductor, /and close them/i)

  const malformedConductor = buildTerminalRolePrompt({ spawnedBy: 'parent-12345678', spawnDepth: 1, cascadeRole: 'conductor' })
  assert.match(malformedConductor, /MISCLASSIFIED ENSEMBLE SUB-TERMINAL/)
  assert.match(malformedConductor, /spawned lane can never be a Cascade conductor/)
  assert.match(malformedConductor, /parent must use open_main_terminal/)

  const worker = buildTerminalRolePrompt({ spawnedBy: 'parent-12345678', spawnDepth: 1, cascadeRole: 'worker' })
  assert.match(worker, /WORKER SUB-TERMINAL at spawn depth 1/)
  assert.match(worker, /do not spawn another terminal/)

  const leaf = buildTerminalRolePrompt({ spawnedBy: 'worker-12345678', spawnDepth: 2 })
  assert.match(leaf, /LEAF SUB-TERMINAL at spawn depth 2/)
  assert.match(leaf, /do not spawn another terminal/)
  assert.doesNotMatch(leaf, /You may own and conduct a Cascade/)

  const side = buildTerminalRolePrompt({ sideParent: 'main-12345678', spawnDepth: 1 })
  assert.match(side, /SIDE SUB-TERMINAL attached to main terminal main-123/)
  assert.match(side, /not a Cascade conductor/)
})

test('fresh terminal delivery rules require a dual-viewport thinkpool Design card', () => {
  assert.ok(THINKPOOL_REMOTE_DELIVERY_RULES.includes(THINKPOOL_DESIGN_DELIVERY_RULE))
  assert.ok(THINKPOOL_RUNTIME_TURN_REMINDER.includes(THINKPOOL_DESIGN_DELIVERY_RULE))
  assert.match(THINKPOOL_DESIGN_DELIVERY_RULE, /both desktop \(1440×900\) and mobile \(390×844\) previews/)
  assert.match(THINKPOOL_DESIGN_DELIVERY_RULE, /Never paste raw HTML into chat/)
  assert.match(THINKPOOL_DESIGN_DELIVERY_RULE, /bare URL or single screenshot/)
  assert.match(THINKPOOL_DESIGN_DELIVERY_RULE, /first build and capture the actual route at both viewports/)
  assert.match(THINKPOOL_DESIGN_DELIVERY_RULE, /compare both artifact captures against the real route/)
  assert.match(THINKPOOL_DESIGN_DELIVERY_RULE, /never hand-recreate it from memory/)
  assert.match(THINKPOOL_DESIGN_DELIVERY_RULE, /Design editing is unavailable/)
  assert.ok(THINKPOOL_DESIGN_DELIVERY_RULE.includes(THINKPOOL_DESIGN_INTERACTION_RULE))
  assert.match(THINKPOOL_DESIGN_DELIVERY_RULE, /Edit in Design.*beneath the producing terminal in its Ensemble row/)
  assert.match(THINKPOOL_DESIGN_DELIVERY_RULE, /do not also surface duplicate inline PNGs/)
  assert.match(THINKPOOL_DESIGN_DELIVERY_RULE, /Surface desktop\/mobile PNGs only when no interactive source-backed Design artifact is available/)
  assert.match(THINKPOOL_DESIGN_INTERACTION_RULE, /auto-stage as optimistic drafts/)
  assert.match(THINKPOOL_DESIGN_INTERACTION_RULE, /complete bridge preview_capture card.*source-backed mockup card offers Edit in Design/)
  assert.match(THINKPOOL_DESIGN_INTERACTION_RULE, /real application source.*fresh correlated desktop\+mobile capture/)
  assert.match(THINKPOOL_DESIGN_INTERACTION_RULE, /Never call a staged draft saved or live/)
  assert.match(THINKPOOL_DESIGN_INTERACTION_RULE, /Edit in Design.*persistent room-level Design workspace/)
  assert.match(THINKPOOL_DESIGN_INTERACTION_RULE, /Design · Page name beneath the producing terminal in its Ensemble row/)
  assert.match(THINKPOOL_DESIGN_INTERACTION_RULE, /creates no terminal, agent runtime, or worker slot/)
  assert.match(THINKPOOL_DESIGN_INTERACTION_RULE, /can be closed from that Ensemble row without deleting the artifact/)
  assert.match(THINKPOOL_DESIGN_INTERACTION_RULE, /queued edits can be reopened, revised, or removed before Apply/)
  assert.match(THINKPOOL_DESIGN_INTERACTION_RULE, /many mockups or options.*one source-backed multi-option board or gallery in one file and one card/)
  assert.match(THINKPOOL_DESIGN_INTERACTION_RULE, /separate files\/cards only when.*independently editable artifacts/)
  assert.match(THINKPOOL_AGENT_CONTRACT, /verification evidence by default.*must not create a transcript card/i)
  assert.match(THINKPOOL_AGENT_CONTRACT, /card=true only for a requested mockup\/Design artifact/i)
  assert.match(THINKPOOL_AGENT_CONTRACT, /Cards require settled desktop\+mobile content/i)
  assert.match(THINKPOOL_DESIGN_INTERACTION_RULE, /Preview is only a temporary interaction mode/)
  assert.match(THINKPOOL_DESIGN_INTERACTION_RULE, /without another agent turn, history search, HTML\/path request, or re-selection/)
})

test('remote artifact delivery never sends phone reviewers to an unrequested login-gated surface', () => {
  assert.ok(THINKPOOL_REMOTE_DELIVERY_RULES.includes(THINKPOOL_REMOTE_ARTIFACT_ACCESS_RULE))
  assert.ok(!CODEX_THINKPOOL_FIRST_TURN_PREAMBLE.includes(THINKPOOL_REMOTE_ARTIFACT_ACCESS_RULE))
  assert.ok(THINKPOOL_RUNTIME_TURN_REMINDER.includes(THINKPOOL_REMOTE_ARTIFACT_ACCESS_RULE))
  assert.match(THINKPOOL_RUNTIME_SALIENCE_REMINDER, /thinkpool-native or authentication-free/)
  assert.match(THINKPOOL_REMOTE_ARTIFACT_ACCESS_RULE, /Every deliverable, including reports, documents, downloads, mockups, and previews/)
  assert.match(THINKPOOL_REMOTE_ARTIFACT_ACCESS_RULE, /private GitHub repo.*not delivery unless explicitly requested/)
  assert.match(THINKPOOL_REMOTE_ARTIFACT_ACCESS_RULE, /existing thinkpool session/)
  assert.match(THINKPOOL_REMOTE_ARTIFACT_ACCESS_RULE, /not just HTTP 200 or host CLI access/)
  assert.match(THINKPOOL_REMOTE_ARTIFACT_ACCESS_RULE, /fresh signed-out mobile browser/)
  assert.match(THINKPOOL_REMOTE_ARTIFACT_ACCESS_RULE, /intended interaction\/download/)
  assert.match(THINKPOOL_REMOTE_ARTIFACT_ACCESS_RULE, /show useful report\/text content in the room/)
  assert.match(THINKPOOL_REMOTE_ARTIFACT_ACCESS_RULE, /Never widen private source or storage access/)
})

test('every runtime reads current terminal image attachments directly', () => {
  assert.ok(THINKPOOL_AGENT_CONTRACT.includes(THINKPOOL_ATTACHED_IMAGE_RULE))
  assert.ok(THINKPOOL_RUNTIME_TURN_REMINDER.includes(THINKPOOL_ATTACHED_IMAGE_RULE))
  const guided = prependAttachedImageGuidance('What should I level?', true)
  assert.match(guided, /^<thinkpool-context>/)
  assert.ok(guided.includes(THINKPOOL_ATTACHED_IMAGE_RULE))
  assert.match(guided, /What should I level\?$/)
  assert.equal(prependAttachedImageGuidance('No attachment here.', false), 'No attachment here.')
  assert.match(THINKPOOL_ATTACHED_IMAGE_RULE, /screenshots, camera photos, and every other supported image attachment identically/)
  assert.match(THINKPOOL_ATTACHED_IMAGE_RULE, /Never search a host screenshot directory/)
  assert.doesNotMatch(THINKPOOL_ATTACHED_IMAGE_RULE, /hotword|claude-shots/i)

  const bridge = fs.readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
  assert.equal([...bridge.matchAll(/const readyImages = await waitForNativeImages/g)].length, 2)
  assert.match(bridge, /waitForNativeImages\(sideFiles, \{ updir: UPDIR \}\)[\s\S]*?child\.runtime[\s\S]*?\? readyImages/)
  assert.match(bridge, /waitForNativeImages\(payload\.files, \{ updir: UPDIR \}\)[\s\S]*?s\.runtime[\s\S]*?\? readyImages/)
})

test('shared thinkpool contract routes every room capability and honors explicit steering', () => {
  assert.match(THINKPOOL_PROMPT_BUNDLE.hash, /^[a-f0-9]{64}$/)
  assert.equal(THINKPOOL_PROMPT_BUNDLE.version, 57)
  assert.deepEqual(THINKPOOL_ROUTED_TOOLS, [
    'read_terminal', 'list_sessions', 'read_session', 'search_past_work', 'list_briefs', 'search_briefs', 'read_brief',
    'read_profile', 'update_profile', 'propose_profile', 'read_mcp_flight_recorder', 'project_intelligence', 'post_to_terminal', 'post_to_session', 'propose_skill',
    'attach_file',
    'list_automations', 'read_automation', 'create_automation', 'update_automation',
    'pause_automation', 'resume_automation', 'delete_automation',
    'spawn_terminal', 'open_main_terminal', 'close_terminal', 'request_user_input',
    'preview_start', 'preview_capture', 'preview_inspect', 'preview_stop',
    'read_review_file', 'run_review_check',
  ])
  const triggeredOnly = new Set(THINKPOOL_CAPABILITY_ROUTES.filter((route) => route.scope === 'triggered').flatMap((route) => route.tools))
  assert.deepEqual([...triggeredOnly], ['read_profile', 'update_profile', 'propose_profile', 'propose_skill'])
  assert.match(buildThinkPoolTurnGuidance({ text: 'Remember that I am 196 cm tall', promptIndex: 3 }), /personal-profile: .*update_profile/)
  assert.match(buildThinkPoolTurnGuidance({ text: 'Remember that I am 196 cm tall', promptIndex: 3 }), /personal-profile: .*propose_profile/)
  assert.doesNotMatch(buildThinkPoolTurnGuidance({ text: 'Fix the API timeout.', promptIndex: 3 }), /read_profile|update_profile|propose_profile/)
  for (const toolName of THINKPOOL_ROUTED_TOOLS) {
    if (triggeredOnly.has(toolName)) assert.doesNotMatch(THINKPOOL_AGENT_CONTRACT, new RegExp(`\\b${toolName}\\b`), `${toolName} is triggered-only and must not spend the base prompt`)
    else assert.match(THINKPOOL_AGENT_CONTRACT, new RegExp(`\\b${toolName}\\b`))
  }
  assert.match(buildThinkPoolTurnGuidance({ text: '/learn the deploy fix', promptIndex: 3 }), /learned-skills: .*propose_skill/)
  assert.doesNotMatch(buildThinkPoolTurnGuidance({ text: 'Fix the API timeout.', promptIndex: 3 }), /propose_skill/)
  assert.match(THINKPOOL_AGENT_CONTRACT, /without waiting for the people to know a tool name, magic word, or workflow/)
  assert.match(THINKPOOL_AGENT_CONTRACT, /Honor explicit steering such as single-lane, do not contact another room/)
  assert.doesNotMatch(THINKPOOL_AGENT_CONTRACT, /multi-source web|metered research lane|call research/i)
  assert.match(THINKPOOL_AGENT_CONTRACT, /Metered and side-effecting capabilities still obey/)
  assert.match(THINKPOOL_AGENT_CONTRACT, /scheduled execution stays in the private background runtime and must not be opened or presented as a visible room terminal/)
  assert.match(THINKPOOL_AGENT_CONTRACT, /guided-setup: For unavoidable human setup, give one action and its success signal, show at most five remaining phases, and verify before continuing\./)
  assert.match(THINKPOOL_AGENT_CONTRACT, /prefix an option description with the exact marker \[recommended\] only when you truly recommend it/)
  assert.match(THINKPOOL_CASCADE_RULE, /Review slices are structurally read-only/)
  assert.match(THINKPOOL_CASCADE_RULE, /A Claude review lane is hard-gated by a deny-by-default read-only tool allowlist and raises no permission card/)
  assert.match(THINKPOOL_CASCADE_RULE, /LAUNCH RECEIPT GATE \(hard invariant\)/)
  assert.match(THINKPOOL_CASCADE_RULE, /every required spawn_terminal or open_main_terminal call returns success with the room-visible terminal ref/)
  assert.match(THINKPOOL_CASCADE_RULE, /internal runtime subagent, background task, or collaboration worker is not a launch receipt/)
  assert.match(THINKPOOL_CASCADE_RULE, /If the required opener is absent, fails, or returns no visible ref, say that it did not start/)
  assert.match(THINKPOOL_AGENT_CONTRACT, /ROOM NOW snapshot as the default roster/)
  assert.match(THINKPOOL_AGENT_CONTRACT, /Terminal names are static room-record identities/)
  assert.match(THINKPOOL_AGENT_CONTRACT, /ordinal-looking name such as T112/)
  assert.match(THINKPOOL_AGENT_CONTRACT, /Never infer a terminal from roster order, task topic, product name/)
  assert.match(THINKPOOL_AGENT_CONTRACT, /Only an unmatched generic placeholder such as Terminal 2 is positional and unsafe/)
  assert.match(THINKPOOL_AGENT_CONTRACT, /roster lookup has its own one-call allowance/)
  assert.match(THINKPOOL_AGENT_CONTRACT, /Never poll with read_terminal/)
  assert.match(THINKPOOL_CASCADE_RULE, /one targeted read_terminal call to collect its result/)
  assert.match(THINKPOOL_CASCADE_RULE, /leave.*visible.*person.*X/i)
  assert.doesNotMatch(THINKPOOL_CASCADE_RULE, /close_terminal immediately|close every worker/i)
  assert.match(THINKPOOL_CASCADE_RULE, /Preserve enough targeted reads for every open worker and the final adversarial review/)
  assert.match(THINKPOOL_RUNTIME_TURN_REMINDER, /do not also surface duplicate inline PNGs/)
  assert.match(THINKPOOL_AGENT_CONTRACT, /Each job has an isolated context/)
  assert.match(THINKPOOL_AGENT_CONTRACT, /Omit path for the authenticated room/)
  assert.match(THINKPOOL_AGENT_CONTRACT, /use the bridge account's read-only authenticated harness/)
  assert.match(THINKPOOL_AGENT_CONTRACT, /ordinary room broadcasts, and refresh-token access are blocked/)
  assert.match(THINKPOOL_AGENT_CONTRACT, /non-mutating roster\/transcript snapshots are allowed/)
  assert.match(THINKPOOL_AGENT_CONTRACT, /read_review_file is approval-free pinned-source access/)
  assert.match(THINKPOOL_AGENT_CONTRACT, /run_review_check executes target-defined code without OS filesystem or network isolation/)
  assert.match(THINKPOOL_AGENT_CONTRACT, /approvalPolicy=never reviewers must not call it and must report the skipped check/)
  assert.match(THINKPOOL_AGENT_CONTRACT, /loading\/public-auth fallback shells/)
  assert.match(THINKPOOL_AGENT_CONTRACT, /arrive after the final response/)
  assert.ok(THINKPOOL_AGENT_CONTRACT.includes(THINKPOOL_CASCADE_RULE))
  assert.ok(THINKPOOL_AGENT_CONTRACT.includes(THINKPOOL_RUNTIME_AUTHORITY_RULE))
  assert.ok(THINKPOOL_AGENT_CONTRACT.includes(THINKPOOL_WRITING_STYLE_RULE))
  assert.ok(THINKPOOL_RUNTIME_TURN_REMINDER.includes(THINKPOOL_WRITING_STYLE_RULE))
  assert.ok(THINKPOOL_RUNTIME_SALIENCE_REMINDER.includes(THINKPOOL_WRITING_STYLE_RULE))
  assert.match(THINKPOOL_WRITING_STYLE_RULE, /Avoid em dashes in your own prose/)
  assert.match(THINKPOOL_WRITING_STYLE_RULE, /exact quotation, code, or data/)
  assert.match(THINKPOOL_RUNTIME_AUTHORITY_RULE, /external terminal multiplexer, orchestrator, agent manager, IDE task runner/)
  assert.match(THINKPOOL_RUNTIME_AUTHORITY_RULE, /authoritative TERMINAL ROLE.*exposed tool schemas win/)

  const registered = ['./bridge.mjs', './viewport.mjs'].flatMap((file) => {
    const source = fs.readFileSync(new URL(file, import.meta.url), 'utf8')
    return [...source.matchAll(/(?:tool|registerTool)\(\s*['"]([^'"]+)['"]/g)].map((match) => match[1])
  })
  assert.deepEqual([...new Set(registered)].sort(), [...THINKPOOL_ROUTED_TOOLS].sort(), 'every registered thinkpool room tool must have a default-route contract')
})

test('current person request owns task scope on every runtime turn', () => {
  assert.ok(THINKPOOL_AGENT_CONTRACT.startsWith(THINKPOOL_TURN_SCOPE_RULE))
  assert.ok(THINKPOOL_RUNTIME_TURN_REMINDER.includes(THINKPOOL_TURN_SCOPE_RULE))
  assert.ok(THINKPOOL_RUNTIME_SALIENCE_REMINDER.includes(THINKPOOL_TURN_SCOPE_RULE))
  assert.ok(buildThinkPoolTurnGuidance({ text: 'Fix it.', promptIndex: 1 }).includes(THINKPOOL_TURN_SCOPE_RULE))
  assert.match(THINKPOOL_TURN_SCOPE_RULE, /current person-authored request delivered to this terminal/)
  assert.match(THINKPOOL_TURN_SCOPE_RULE, /context, not assignments/)
  assert.match(THINKPOOL_TURN_SCOPE_RULE, /Resolve terse follow-ups against this terminal’s own current task first/)
  assert.match(THINKPOOL_TURN_SCOPE_RULE, /“This terminal”.*mean the current lane, never a sibling/)
  assert.match(THINKPOOL_TURN_SCOPE_RULE, /current lane itself contains more than one plausible active task/)
  assert.match(THINKPOOL_TURN_SCOPE_RULE, /do not manufacture ambiguity from sibling lanes or historical context/)
  assert.match(THINKPOOL_TURN_SCOPE_RULE, /inside this terminal's assigned task and worktree/)
})

test('Claude installs the shared thinkpool runtime contract at boot and refreshes only on recovery', () => {
  const source = fs.readFileSync(new URL('./claude-session.mjs', import.meta.url), 'utf8')
  assert.match(source, /buildThinkPoolTurnGuidance/)
  assert.match(source, /usesFullThinkPoolReminder/)
  assert.match(source, /const TP_ROOM_REMINDER = \[[\s\S]*?THINKPOOL_RUNTIME_TURN_REMINDER,/)
  assert.doesNotMatch(source, /PEER FIRST:/)
  assert.doesNotMatch(source, /PEER: before substantive work/)
  assert.match(THINKPOOL_AGENT_CONTRACT, /ROOM NOW snapshot as the default roster/)
  assert.match(THINKPOOL_AGENT_CONTRACT, /roster lookup has its own one-call allowance/)
  assert.match(source, /sendTurn\(text, options = \{\}\)/)
  assert.match(source, /lastTurnCause = normalizeThinkPoolTurnCause\(options\?\.turnCause\)/)
  assert.match(source, /m\.subtype !== 'aborted' && lastTurnCause !== 'worker_completion'/)
  assert.match(source, /if \(!suggest \|\| lastTurnCause === 'worker_completion'\) return/)
})

test('turn guidance avoids periodic full-contract reinjection and routes relevant work immediately', () => {
  assert.equal(buildThinkPoolTurnGuidance({ text: 'Fix the parser.', promptIndex: 0 }), THINKPOOL_RUNTIME_TURN_REMINDER)
  assert.equal(buildThinkPoolTurnGuidance({ text: 'Fix the parser.', promptIndex: 5 }), THINKPOOL_RUNTIME_SALIENCE_REMINDER)
  assert.equal(buildThinkPoolTurnGuidance({ text: 'Fix the parser.', promptIndex: 1 }), THINKPOOL_RUNTIME_SALIENCE_REMINDER)
  assert.ok(THINKPOOL_RUNTIME_SALIENCE_REMINDER.length < 1_600)
  const cascade = buildThinkPoolTurnGuidance({ text: 'Cascade this build with tiered worker lanes.', promptIndex: 2 })
  assert.match(cascade, /work-routing:/)
  assert.ok(cascade.includes(THINKPOOL_CASCADE_RULE))
  assert.match(cascade, /never declare the Cascade done or yield a final result while owned workers remain uncollected/)
  assert.match(cascade, /Run an adversarial review after builders/)
  const requestedMains = buildThinkPoolTurnGuidance({
    text: 'Spawn two separate terminals for me and Conrad to work on this Reddit comment marketing. Hand off.',
    promptIndex: 2,
  })
  assert.match(requestedMains, /work-routing:/)
  assert.match(requestedMains, /uses open_main_terminal, even for ordinary work or a handoff/)
  assert.match(requestedMains, /new or separate terminal, main-terminal routing wins/)
  assert.match(requestedMains, /spawn_terminal is only for agent-decided bounded worker slices/)
  const correction = buildThinkPoolTurnGuidance({ text: 'not ensemble lanes, new terminals ffs', promptIndex: 3 })
  assert.match(correction, /work-routing:/)
  assert.match(correction, /main-terminal routing wins/)
  const visual = buildThinkPoolTurnGuidance({ text: 'Make the mobile UI responsive.', promptIndex: 2 })
  assert.match(visual, /visual-proof:/)
  assert.match(visual, /DESIGN ROUTE:/)
  assert.match(visual, /application-preview deliverables use preview_capture with card=true/)
  assert.match(visual, /source-aware Design build command/)
  assert.match(visual, /selector-based source matching labeled as fallback/)
  assert.match(visual, /Ordinary verification captures stay inline evidence and must not create cards/)
  assert.match(visual, /Do not duplicate the card renders as inline PNGs/)
  for (const text of ['hand this off to a new terminal', 'Write a handoff for Conrad', 'hand it over to the landing page terminal', 'hand off']) {
    assert.match(buildThinkPoolTurnGuidance({ text, promptIndex: 2 }), /visible-handoff: For a handoff, write the goal/, text)
  }
  assert.doesNotMatch(buildThinkPoolTurnGuidance({ text: 'On the other hand, this offset is wrong.', promptIndex: 2 }), /visible-handoff:/)
  const lookup = buildThinkPoolTurnGuidance({ text: 'Look up the latest provider docs.', promptIndex: 3 })
  assert.doesNotMatch(lookup, /external-research:|metered research lane|call research/i)
  assert.equal(buildThinkPoolTurnGuidance({ text: 'Continue.', promptIndex: 3, forceFull: true }), THINKPOOL_RUNTIME_TURN_REMINDER)
})

test('trusted worker completion turns stay compact without letting authored text bypass routing', () => {
  const syntheticText = '[thinkpool worker completion signal]\nA worker finished.'
  const trusted = buildThinkPoolTurnGuidance({
    text: syntheticText,
    promptIndex: 4,
    turnCause: 'worker_completion',
  })
  assert.equal(trusted, THINKPOOL_WORKER_COMPLETION_REMINDER)
  assert.doesNotMatch(trusted, /work-routing:|CASCADE WORKFLOW/)
  assert.ok(trusted.length <= THINKPOOL_RUNTIME_SALIENCE_REMINDER.length + 400)
  assert.equal(usesFullThinkPoolReminder({ promptIndex: 0, forceFull: true, turnCause: 'worker_completion' }), false)

  const pastedByPerson = buildThinkPoolTurnGuidance({ text: syntheticText, promptIndex: 4 })
  assert.match(pastedByPerson, /work-routing:/)
  assert.ok(pastedByPerson.includes(THINKPOOL_CASCADE_RULE))
  assert.equal(normalizeThinkPoolTurnCause('worker_completion'), 'worker_completion')
  assert.equal(normalizeThinkPoolTurnCause('worker-completion'), null)
  assert.equal(normalizeThinkPoolTurnCause(syntheticText), null)
})

test('unchanged room snapshots are omitted between periodic refreshes', () => {
  let age = '1m ago'
  let state = 'Blocked'
  const select = createRoomContextSelector(() => `ROOM NOW:\n- lane-1 · "Lane" · agent · ${state} · ${age} — done`)
  assert.match(select(), /Blocked/)
  age = '2m ago'
  assert.equal(select(), '')
  assert.match(select({ force: true }), /Blocked/)
  state = 'Working'
  assert.match(select(), /Working/)
})

test('all runtimes receive the bridge-derived terminal role before generic room workflow', () => {
  const bridge = fs.readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
  const claude = fs.readFileSync(new URL('./claude-session.mjs', import.meta.url), 'utf8')
  const codex = fs.readFileSync(new URL('./codex-session.mjs', import.meta.url), 'utf8')

  assert.match(bridge, /const terminalRolePrompt = \[buildTerminalRolePrompt\(\{/)
  assert.match(bridge, /promptBundle: THINKPOOL_PROMPT_BUNDLE/)
  assert.match(bridge, /spawnedBy: entry\.spawnedBy,[\s\S]*?spawnDepth: entry\.spawnDepth,[\s\S]*?cascadeRole: entry\.cascadeRole,[\s\S]*?flowRole: entry\.flowRole/)
  assert.match(bridge, /const canOpenMainConductor = isIndependentMain && entry\.cascadeRole !== 'conductor'/)
  assert.match(bridge, /const canSpawnWorkers = isIndependentMain/)
  assert.match(bridge, /'open_main_terminal',[\s\S]*?spawnDepth: 0,[\s\S]*?cascadeRole: 'conductor',[\s\S]*?hop: 0/)
  assert.match(bridge, /new, separate, independent, top-level, or main terminal—even for ordinary work or a handoff/)
  assert.match(THINKPOOL_CASCADE_RULE, /new, separate, independent, top-level, or main terminal uses open_main_terminal/)
  assert.match(codex, /buildThinkPoolTurnGuidance/)
  assert.match(bridge, /'spawn_terminal',[\s\S]*?spawnedBy: id, spawnDepth: childSpawnDepth, cascadeRole: 'worker', cascade, hop: childHop/)
  assert.match(bridge, /spawnDepth: entry\.spawnDepth \|\| 0, cascadeRole: entry\.cascadeRole \|\| null, cascade: entry\.cascade \|\| null, workerSettled: entry\.workerSettled === true, hop: entry\.hop \|\| 0/)
  assert.match(bridge, /spawnDepth: rec\.spawnDepth, cascadeRole: rec\.cascadeRole, cascade: rec\.cascade, workerSettled: rec\.workerSettled, hop: rec\.hop/)
  assert.doesNotMatch(bridge, /cascadeRole: z\.enum/)

  assert.match(claude, /\.\.\.\(terminalRolePrompt \? \[terminalRolePrompt\] : \[\]\),[\s\S]*?\.\.\.\(rolePrompt/)
  assert.match(claude, /const role = String\(terminalRolePrompt \|\| ''\)\.trim\(\)/)
  assert.match(codex, /firstTurn \? CODEX_THINKPOOL_FIRST_TURN_PREAMBLE : '',[\s\S]*?fullReminder \? terminalRolePrompt[\s\S]*?buildThinkPoolTurnGuidance[\s\S]*?rolePrompt \|\| CODEX_ROOM_CASCADE_REMINDER/)
  const hermes = fs.readFileSync(new URL('./hermes-session.mjs', import.meta.url), 'utf8')
  assert.match(hermes, /firstTurn \|\| fullReminder \? terminalRolePrompt : '',[\s\S]*?buildThinkPoolTurnGuidance[\s\S]*?firstTurn \|\| fullReminder \? rolePrompt : ''/)
  assert.doesNotMatch(claude, /cmux/i)
  assert.doesNotMatch(codex, /cmux/i)
  assert.doesNotMatch(hermes, /cmux/i)
})

test('both top-level openers expose every supported runtime without weakening review safety', () => {
  const bridge = fs.readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
  assert.match(HERMES_VISIBLE_WORKER_FALLBACK_RULE, /native Claude provider as unavailable/)
  assert.match(HERMES_VISIBLE_WORKER_FALLBACK_RULE, /runtime="hermes"/)
  assert.match(HERMES_VISIBLE_WORKER_FALLBACK_RULE, /top-level terminal of any runtime/)
  assert.match(HERMES_VISIBLE_WORKER_FALLBACK_RULE, /spawn_terminal or open_main_terminal/)
  assert.match(HERMES_VISIBLE_WORKER_FALLBACK_RULE, /permission-gated, not structurally read-only/)
  assert.match(HERMES_VISIBLE_WORKER_FALLBACK_RULE, /Never use hidden Hermes delegate_task/)
  assert.equal([...bridge.matchAll(/runtime: z\.enum\(\['claude', 'codex', 'hermes', 'opencode', 'antigravity'\]\)/g)].length, 2)
  assert.match(bridge, /OpenCode supports ordinary scaffold, feature, and fix lanes only/)
  assert.match(bridge, /Structured runtime role rejected: \$\{runtime\}/)
  assert.doesNotMatch(bridge, /runtime === 'hermes' && \(!worker \|\| entry\.runtime !== 'hermes'\)/)
  assert.match(bridge, /resolveHermesOpenModel\(args\?\.model, catalog/)
  assert.match(bridge, /canSpawnWorkers \? HERMES_VISIBLE_WORKER_FALLBACK_RULE/)
  assert.match(bridge, /nativeClaudeFallbackHint\(\{ parentRuntime: entry\.runtime/)
})

test('worker routing names connected Anthropic-compatible providers and rejects unknown references', () => {
  const bridge = fs.readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
  assert.match(bridge, /const registeredProviderChoices = \(\) => providerChoiceLabels\(announceProviders\(\)\)/)
  assert.match(bridge, /resolveProviderRef\(args\.provider\)/)
  assert.match(bridge, /Unknown registered provider/)
  assert.match(bridge, /built-in Claude login was not used/)
  assert.equal([...bridge.matchAll(/registered Claude-compatible provider name or id/g)].length, 2)
})
