import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import * as L from './side-lane.mjs'
import { startOpenCodeSession } from './opencode-session.mjs'
import { startCodexSession } from './codex-session.mjs'
import { laneBusyOf, settleLaneBusy } from './cross-terminal.mjs'

const bridgeSource = readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(predicate, timeoutMs = 5000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await sleep(10)
  }
  return predicate()
}
function cut(a, b) {
  const i = bridgeSource.indexOf(a)
  const z = bridgeSource.indexOf(b, i)
  if (i < 0 || z < 0) throw new Error('missing block: ' + a)
  return bridgeSource.slice(i, z)
}

const termBlock = cut('        const sideTerminal = applySideContextTerminal', '        if (terminalBoundary && entry.workerCompletionsInFlight')
function wire(entry) {
  return (evt) => {
    if (entry.sideContextsInFlight?.length && (evt.kind === 'assistant' || evt.kind === 'tool_result') && !evt.parentToolUseId) {
      entry._sideContextTurnOutput = true
    }
    if (evt.kind !== 'result' && evt.kind !== 'error') return
    new Function(
      'entry', 'evt', 'id', 'applySideContextTerminal', 'SIDE_CONTEXT_KEPT_MESSAGE', 'stampEvent', 'pushLog', 'bcast', termBlock,
    )(
      entry, evt, entry.id, L.applySideContextTerminal, L.SIDE_CONTEXT_KEPT_MESSAGE,
      () => {}, (target, event) => target.log.push(event), () => {},
    )
  }
}

function mkEntry(extra = {}) {
  const entry = {
    id: 'main', runtime: 'opencode', log: [], pending: new Map(),
    pendingSideContexts: [], sideContextsInFlight: [], sideContextsInFlightPreface: null,
    sideContextsHold: false, pendingRecap: null, pendingCheckpoint: null,
    _sideContextTurnOutput: false, _turnRev: 5, flushCalls: 0,
    flush() { this.flushCalls += 1 },
    ...extra,
  }
  return entry
}

const dead = () => ({
  alive: false, start() {}, end() {}, async notify() {}, async request(m) { throw new Error('spawn failed at ' + m) },
})
function attachOpenCode(entry) {
  entry.session = startOpenCodeSession({ cwd: '/tmp', lazy: true, clientFactory: dead, onEvent: wire(entry) })
  return entry.session
}
const dispatchDeps = {
  ensureHostLane: async () => ({ ok: true }),
  dispatchTurn: (target, prompt) => ({ accepted: target.session.sendTurn(prompt) !== false }),
}

const carryBlock = cut('      if (s.pendingRecap || s.pendingCheckpoint) s.profileHinted = false', '      const profileHint = await')
const decideBlock = cut('    const accepted = s.session.sendTurn(sendText', '      s.briefTurnAccess = createBriefTurnAccess') + '}'
function personTurn(s, mid = () => {}) {
  const carried = []
  const args = {
    s, carried, takeCarriedSideContexts: L.takeCarriedSideContexts,
    finishJournalDispatch() {}, syncStructuredTurn() {}, releaseRejectedColdStart() {},
    hostAdmission: {}, turnOptions: {}, sendText: 'hi', turnCid: null,
    transitionCommand() {}, wasSettled: false, beginStructuredTurn() {}, mid,
  }
  new Function(...Object.keys(args), carryBlock + '\nmid();\n' + decideBlock)(...Object.values(args))
  return carried
}

// ── E1 + E2: two failed turns then one successful turn delivers H1 + recap exactly once ──
test('two failed turns in a row then a success delivers H1 and the recap exactly once', async () => {
  const entry = mkEntry({
    pendingSideContexts: ['H1'], pendingRecap: 'RECAP BODY', pendingCheckpoint: 'CHECKPOINT BODY',
  })
  attachOpenCode(entry)
  const first = await L.runSideContextDispatch(entry, dispatchDeps)
  assert.equal(first.status, 'dispatched')
  await waitFor(() => entry.log.some((e) => e.kind === 'control'))
  assert.deepEqual(entry.pendingSideContexts, ['H1'])
  assert.deepEqual(entry.sideContextsInFlight, [])
  assert.equal(entry.sideContextsHold, true)
  assert.equal(entry.pendingRecap, 'RECAP BODY', 'combined-turn recap restored after failed start')
  assert.equal(entry.pendingCheckpoint, 'CHECKPOINT BODY')
  assert.equal(entry.sideContextsInFlightPreface, null)

  // Second turn: person writes while the runtime is still broken. The carried
  // handoff is kept queued AND tracked in flight, so its failure keeps it.
  attachOpenCode(entry)
  const flushBefore = entry.flushCalls
  const carried2 = personTurn(entry)
  assert.deepEqual(carried2, ['RECAP BODY', 'CHECKPOINT BODY', 'H1'])
  assert.ok(entry.flushCalls > flushBefore, 'accepted person turn flushes carried handoffs')
  assert.deepEqual(entry.pendingSideContexts, ['H1'])
  assert.deepEqual(entry.sideContextsInFlight, ['H1'])
  assert.equal(entry.sideContextsHold, false)
  assert.equal(entry._sideContextTurnOutput, false)
  assert.deepEqual(entry.sideContextsInFlightPreface, { recap: 'RECAP BODY', checkpoint: 'CHECKPOINT BODY' })
  await waitFor(() => entry.log.filter((e) => e.kind === 'control').length >= 2 && entry.sideContextsInFlight.length === 0)
  assert.deepEqual(entry.pendingSideContexts, ['H1'])
  assert.deepEqual(entry.sideContextsInFlight, [])
  assert.equal(entry.sideContextsHold, true)
  assert.equal(entry.pendingRecap, 'RECAP BODY')
  assert.equal(entry.pendingCheckpoint, 'CHECKPOINT BODY')
  assert.equal(entry.log.filter((e) => e.kind === 'control' && e.text === L.SIDE_CONTEXT_KEPT_MESSAGE).length, 2)

  // Third turn: person writes and this one succeeds.
  entry.session = { turnActive: false, sendTurn() { entry.session.turnActive = true; return true } }
  const carried3 = personTurn(entry)
  assert.deepEqual(carried3, ['RECAP BODY', 'CHECKPOINT BODY', 'H1'])
  assert.deepEqual(entry.pendingSideContexts, ['H1'])
  assert.deepEqual(entry.sideContextsInFlight, ['H1'])
  assert.deepEqual(entry.sideContextsInFlightPreface, { recap: 'RECAP BODY', checkpoint: 'CHECKPOINT BODY' })
  assert.equal(entry.pendingRecap, null)
  const emit = wire(entry)
  emit({ kind: 'assistant', blocks: [{ type: 'text', text: 'done' }], parentToolUseId: null })
  entry.session.turnActive = false
  emit({ kind: 'result', subtype: 'success' })
  assert.deepEqual(entry.pendingSideContexts, [])
  assert.deepEqual(entry.sideContextsInFlight, [])
  assert.equal(entry.sideContextsInFlightPreface, null)
  assert.equal(entry.pendingRecap, null)
  assert.equal(entry.pendingCheckpoint, null)
  assert.equal(entry.sideContextsHold, false)
  const fourth = await L.runSideContextDispatch(entry, {
    ensureHostLane: async () => ({ ok: true }),
    dispatchTurn: () => { throw new Error('must not deliver twice') },
    flush: () => {},
  })
  assert.equal(fourth.status, 'empty')
})

test('a steer carrying H2 while H1 is in flight keeps both queued and tracks both in flight', () => {
  const entry = mkEntry({ pendingSideContexts: ['H1', 'H2'], sideContextsInFlight: ['H1'] })
  entry.session = { turnActive: true, sendTurn() { return true } }
  const carried = personTurn(entry)
  assert.deepEqual(carried, ['H2'])
  assert.deepEqual(entry.pendingSideContexts, ['H1', 'H2'], 'original queue order kept; H2 stays queued')
  assert.deepEqual(entry.sideContextsInFlight, ['H1', 'H2'], 'H2 appended to existing in-flight H1')
  assert.equal(entry._sideContextTurnOutput, false)
})

// ── E2: preface restore/drop and persistence ────────────────────────────────
test('combined turn failure restores recap and checkpoint unless newer ones exist; acknowledgment drops them', () => {
  const entry = mkEntry({
    pendingSideContexts: ['H1'], sideContextsInFlight: ['H1'],
    sideContextsInFlightPreface: { recap: 'OLD RECAP', checkpoint: 'OLD CHECK' },
    pendingRecap: null, pendingCheckpoint: null,
  })
  assert.equal(L.applySideContextTerminal(entry, { kind: 'error' }, { turnActive: false, hadOutput: false }), 'keep-pending')
  assert.equal(entry.pendingRecap, 'OLD RECAP')
  assert.equal(entry.pendingCheckpoint, 'OLD CHECK')
  assert.deepEqual(entry.pendingSideContexts, ['H1'])
  assert.equal(entry.sideContextsInFlightPreface, null)

  const newer = mkEntry({
    pendingSideContexts: ['H1'], sideContextsInFlight: ['H1'],
    sideContextsInFlightPreface: { recap: 'OLD RECAP', checkpoint: 'OLD CHECK' },
    pendingRecap: 'NEW RECAP', pendingCheckpoint: 'NEW CHECK',
  })
  assert.equal(L.applySideContextTerminal(newer, { kind: 'error' }, { turnActive: false, hadOutput: false }), 'keep-pending')
  assert.equal(newer.pendingRecap, 'NEW RECAP', 'newer recap wins')
  assert.equal(newer.pendingCheckpoint, 'NEW CHECK', 'newer checkpoint wins')

  const acked = mkEntry({
    pendingSideContexts: ['H1'], sideContextsInFlight: ['H1'],
    sideContextsInFlightPreface: { recap: 'OLD RECAP', checkpoint: 'OLD CHECK' },
    pendingRecap: null, pendingCheckpoint: null,
  })
  assert.equal(L.applySideContextTerminal(acked, { kind: 'result', subtype: 'success' }, { turnActive: false, hadOutput: true }), 'acknowledge')
  assert.equal(acked.pendingRecap, null)
  assert.equal(acked.pendingCheckpoint, null)
  assert.equal(acked.sideContextsInFlightPreface, null)
})

// ── E3: a new Bring to main is an explicit retry and clears the hold ─────────
test('new Bring to main while main is idle and held starts the kept handoff with it', async () => {
  const s = mkEntry({
    pendingSideContexts: ['H1'], sideContextsInFlight: [], sideContextsHold: true,
    _busyAnn: false, session: { turnActive: false, sendTurn: () => true }, sideTask: '',
  })
  const side = {
    id: 'side', log: [],
    sideHandback: { parentId: 'main', by: 'Ada', turnRev: 5, capture: { text: '## Conclusion\nnew answer', fallback: '' } },
    flush() {},
  }
  const sessions = new Map([['main', s], ['side', side]])
  const block = bridgeSource.slice(bridgeSource.indexOf('function syncStructuredTurn('), bridgeSource.indexOf('function schedulePendingWorkerCompletions('))
  const env = {
    ...L, laneBusyOf, settleLaneBusy, readLaneWorkGit: () => null, sessions, announce() {}, bcast() {},
    stampEvent: (event) => event, pushLog: (target, event) => target.log.push(event),
    ensureHostLane: async () => ({ ok: true }), releaseRejectedColdStart() {},
  }
  const { dispatchPendingSideContexts } = new Function(...Object.keys(env), block + '\nreturn { dispatchPendingSideContexts }')(...Object.values(env))
  L.handleSideHandbackTurn({
    entry: side, id: 'side', evt: { kind: 'result', subtype: 'success', turnRev: 5 }, sessions,
    pushLog: (target, event) => target.log.push(event),
    dispatchPendingSideContexts,
  })
  await waitFor(() => s.sideContextsInFlight.length > 0)
  assert.equal(s.sideContextsHold, false, 'explicit Bring to main clears the hold')
  assert.equal(s.sideContextsInFlight.length, 2, 'kept H1 and the new handoff start in one turn')
  assert.ok(s.sideContextsInFlight.includes('H1'))
  assert.deepEqual(s.pendingSideContexts.length, 2)
  assert.equal(side.log.at(-1).text, L.SIDE_HANDOFF_BROUGHT_LINE)

  // If that turn also fails before output, the hold returns and both stay queued.
  wire(s)({ kind: 'error', recoverable: false })
  assert.equal(s.sideContextsHold, true)
  assert.deepEqual(s.sideContextsInFlight, [])
  assert.equal(s.pendingSideContexts.length, 2)
  assert.equal(s.log.at(-1).text, L.SIDE_CONTEXT_KEPT_MESSAGE)
})

// ── E4: Codex startup hangs twice aborts without a person Stop ──────────────
test('Codex startup that hangs twice keeps H1 queued; only a person Stop acknowledges an aborted turn', async () => {
  let now = 0
  let iv
  const s = mkEntry({ runtime: 'codex', pendingSideContexts: ['H1'], session: null })
  let sent = 0
  let spawned = 0
  s.session = startCodexSession({
    cwd: '/tmp', env: { ...process.env }, onEvent: wire(s),
    mcpHttpFactory: async () => ({ url: 'http://127.0.0.1:1/x', token: 't', close: async () => {}, handoff: async () => {} }),
    appServerGate: () => ({ ok: true, enabled: true }),
    appServerFactory: () => {
      let rej
      return {
        alive: true,
        start: () => new Promise((_, reject) => { rej = reject }),
        initialize: () => new Promise(() => {}),
        request: () => new Promise(() => {}),
        startTurn: async () => { sent += 1 },
        interrupt: async () => {},
        end() { rej?.(new Error('closed')) },
      }
    },
    spawnImpl: () => {
      spawned += 1
      const c = new EventEmitter()
      c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.stdin = new PassThrough(); c.kill = () => {}
      return c
    },
    stallOptions: { now: () => now, setInterval: (fn) => { iv = fn; return 1 }, clearInterval() {}, stallMs: 10, forceStopMs: 100 },
  })
  const first = await L.runSideContextDispatch(s, {
    ensureHostLane: async () => ({ ok: true }),
    dispatchTurn: (target, prompt) => ({ accepted: target.session.sendTurn(prompt) !== false }),
    flush: () => {},
  })
  assert.equal(first.status, 'dispatched')
  for (let i = 0; i < 6; i++) { now += 150; iv(); await sleep(30) }
  assert.equal(sent, 0, 'prompt never reached an App Server turn')
  assert.equal(spawned, 0, 'no exec retry spawned')
  assert.ok(s.log.some((e) => e.kind === 'control' && e.text === L.SIDE_CONTEXT_KEPT_MESSAGE), 'unexplained abort keeps the handoff queued')
  assert.deepEqual(s.pendingSideContexts, ['H1'])
  assert.deepEqual(s.sideContextsInFlight, [])
  assert.equal(s.sideContextsHold, true)
  assert.equal(s.session.turnActive, false)
  s.session.end()

  // A real person Stop (marker placed when code-abort is admitted) still acknowledges.
  const stopped = mkEntry({ pendingSideContexts: ['H1'], sideContextsInFlight: ['H1'], _personStoppedTurnRev: 5 })
  wire(stopped)({ kind: 'result', subtype: 'aborted', turnRev: 5 })
  assert.deepEqual(stopped.pendingSideContexts, [])
  assert.deepEqual(stopped.sideContextsInFlight, [])
})

// ── E5: provider switch has no interrupted recovery; restart still waits ────
test('a switch to Codex schedules at open, while a restart of an interrupted main waits for recovery', () => {
  assert.equal(L.shouldScheduleSideContextsAtOpen({ pending: ['H1'], interrupted: true, pendingRecap: true, lazy: false, runtime: 'codex' }), true)
  assert.equal(L.shouldScheduleSideContextsAtOpen({ pending: ['H1'], recovering: true, pendingRecap: true, lazy: false, runtime: 'codex' }), false)
  assert.equal(L.shouldScheduleSideContextsAtOpen({ pending: ['H1'], recovering: true, pendingRecap: false, lazy: true, runtime: 'claude' }), false)
})

// ── E6: restore only what the refused turn actually carried ─────────────────
test('a finished in-flight H1 is not restored when H2 was the carried handoff and the turn is refused', () => {
  const s = mkEntry({
    pendingSideContexts: ['H1', 'H2'], sideContextsInFlight: ['H1'],
    session: { sendTurn: () => false },
  })
  const carried = personTurn(s, () => {
    // H1 finishes while the person's turn is being prepared.
    L.applySideContextTerminal(s, { kind: 'result', subtype: 'success' }, { hadOutput: true })
  })
  assert.deepEqual(carried, ['H2'])
  assert.deepEqual(s.pendingSideContexts, ['H2'], 'H1 was already delivered and must not return')
  assert.deepEqual(s.sideContextsInFlight, [], 'finished H1 is not back in flight')
})

test('restart while a person turn carrying H1 is running: resumable keeps in-flight, non-resumable requeues recap and H1 once', async () => {
  // Build the accepted state with the real bridge carry/accept block.
  const base = mkEntry({ pendingSideContexts: ['H1'], pendingRecap: 'PERSON RECAP', pendingCheckpoint: 'PERSON CHECK' })
  base.session = { turnActive: false, sendTurn() { return true } }
  const carried = personTurn(base)
  assert.deepEqual(carried, ['PERSON RECAP', 'PERSON CHECK', 'H1'])
  assert.deepEqual(base.sideContextsInFlight, ['H1'])
  assert.deepEqual(base.sideContextsInFlightPreface, { recap: 'PERSON RECAP', checkpoint: 'PERSON CHECK' })
  const saved = {
    pending: [...base.pendingSideContexts], inFlight: [...base.sideContextsInFlight],
    preface: { ...base.sideContextsInFlightPreface },
  }

  // Resumable restart: in-flight stays attached to the resumed turn.
  const resumed = L.restoreSideContextState({ pending: saved.pending, inFlight: saved.inFlight, interrupted: true, resumed: true })
  const resumedPreface = L.resolveRestoredSideContextPreface({
    inFlight: resumed.inFlight, pendingRecap: null, pendingCheckpoint: null, preface: saved.preface,
  })
  assert.deepEqual(resumed.inFlight, ['H1'])
  assert.deepEqual(resumedPreface.preface, { recap: 'PERSON RECAP', checkpoint: 'PERSON CHECK' })
  assert.equal(L.shouldScheduleSideContextsAtOpen({ pending: resumed.pending, recovering: true, pendingRecap: false }), false)
  const resumedEntry = mkEntry({
    pendingSideContexts: resumed.pending, sideContextsInFlight: resumed.inFlight,
    sideContextsInFlightPreface: resumedPreface.preface,
  })
  assert.equal(L.applySideContextTerminal(resumedEntry, { kind: 'result', subtype: 'success' }, { hadOutput: true }), 'acknowledge')
  assert.deepEqual(resumedEntry.pendingSideContexts, [])
  assert.deepEqual(resumedEntry.sideContextsInFlight, [])
  assert.equal(resumedEntry.sideContextsInFlightPreface, null)

  // Non-resumable restart: in-flight is requeued and preface returns to carry fields.
  const requeued = L.restoreSideContextState({ pending: saved.pending, inFlight: saved.inFlight, interrupted: true, resumed: false })
  const requeuedPreface = L.resolveRestoredSideContextPreface({
    inFlight: requeued.inFlight, pendingRecap: null, pendingCheckpoint: null, preface: saved.preface,
  })
  assert.deepEqual(requeued.inFlight, [])
  assert.deepEqual(requeued.pending, ['H1'])
  assert.equal(requeuedPreface.preface, null)
  assert.equal(requeuedPreface.recap, 'PERSON RECAP')
  assert.equal(requeuedPreface.checkpoint, 'PERSON CHECK')
  assert.equal(L.shouldScheduleSideContextsAtOpen({ pending: requeued.pending, recovering: true, pendingRecap: true }), false)
  const requeuedEntry = mkEntry({
    pendingSideContexts: requeued.pending, sideContextsInFlight: requeued.inFlight,
    pendingRecap: requeuedPreface.recap, pendingCheckpoint: requeuedPreface.checkpoint,
  })
  let sends = 0
  const dispatched = await L.runSideContextDispatch(requeuedEntry, {
    ensureHostLane: async () => ({ ok: true }),
    dispatchTurn: (_target, prompt) => { sends += 1; assert.match(prompt, /H1/); return { accepted: true } },
    flush: () => {},
  })
  assert.equal(dispatched.status, 'dispatched')
  assert.equal(sends, 1, 'H1 delivered once after the recovered turn settles')
  assert.equal(L.applySideContextTerminal(requeuedEntry, { kind: 'result', subtype: 'success' }, { hadOutput: true }), 'acknowledge')
  assert.deepEqual(requeuedEntry.pendingSideContexts, [])
  const again = await L.runSideContextDispatch(requeuedEntry, {
    ensureHostLane: async () => ({ ok: true }),
    dispatchTurn: () => { sends += 1; return { accepted: true } },
    flush: () => {},
  })
  assert.equal(again.status, 'empty')
  assert.equal(sends, 1)
})

test('a plain message during a handoff turn does not requeue a handoff main already answered', () => {
  const entry = { pendingSideContexts: ['H1'], sideContextsInFlight: ['H1'], _sideContextTurnOutput: true }
  entry._carriedTurnContext = L.captureCarriedTurnContext(entry)
  L.acceptCarriedTurnContext(entry)
  assert.equal(entry._sideContextTurnOutput, true)
  const action = L.applySideContextTerminal(entry, { kind: 'error' }, { turnActive: false, hadOutput: entry._sideContextTurnOutput })
  assert.equal(action, 'acknowledge')
  assert.deepEqual(entry.pendingSideContexts, [])
})
