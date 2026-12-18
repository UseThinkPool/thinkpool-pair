import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { SIDE_RECAP_CAP, appendSideContext, assistantTextSince, dispatchSideContexts, sideContextBlock, sideMainTurnPrompt, sideSnapshot } from './side-lane.mjs'

const bridgeSource = readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')

test('side snapshot is bounded and text-only', () => {
  const log = Array.from({ length: 80 }, (_, i) => ({
    kind: i % 2 ? 'assistant' : 'you',
    text: i % 2 ? undefined : `question ${i} ${'x'.repeat(300)}`,
    blocks: i % 2 ? [{ type: 'text', text: `answer ${i} ${'y'.repeat(300)}` }, { type: 'tool_use', name: 'Bash' }] : undefined,
  }))
  const recap = sideSnapshot(log)
  // SIDE_RECAP_CAP bounds transcript body; the shared recap's authority framing is
  // intentionally outside it and grew when current-person task precedence was added.
  assert.ok(recap.length <= SIDE_RECAP_CAP + 700, `framing stays close to cap (${recap.length})`)
  assert.doesNotMatch(recap, /tool_use|Bash/)
  assert.doesNotMatch(recap, /deterministic checkpoint/i)
  assert.match(recap, /SIDE CONTEXT: bounded snapshot from the parent terminal/)
  assert.match(recap, /side task is the sole active assignment/i)
  assert.doesNotMatch(recap, /after a model\/provider switch|memory was reset by the switch/i)
  assert.match(recap, /answer 79/)
})

test('assistantTextSince extracts only handoff-turn prose', () => {
  const log = [
    { kind: 'assistant', seq: 3, blocks: [{ type: 'text', text: 'old answer' }] },
    { kind: 'you', seq: 4, text: 'hidden prompt' },
    { kind: 'assistant', seq: 5, blocks: [{ type: 'thinking', thinking: 'secret' }, { type: 'text', text: 'Conclusion\nEvidence' }] },
  ]
  assert.equal(assistantTextSince(log, 4), 'Conclusion\nEvidence')
})

test('sideContextBlock is source-attributed and compact', () => {
  const text = sideContextBlock({ sideId: '12345678-abcd', sideName: 'Side · auth race', task: 'Inspect auth', summary: 'Race confirmed.' })
  assert.match(text, /Side · auth race \(12345678\)/)
  assert.match(text, /Task: Inspect auth/)
  assert.match(text, /Race confirmed\./)
})

test('appendSideContext keeps only the newest bounded handoffs', () => {
  assert.deepEqual(appendSideContext(['a', 'b', 'c', 'd'], 'e'), ['b', 'c', 'd', 'e'])
  assert.deepEqual(appendSideContext(null, 'first'), ['first'])
})

test('Bring to main dispatches an idle parent immediately', () => {
  const sent = []
  const outcome = dispatchSideContexts({ contexts: ['handoff A'], busy: false, sendTurn: (prompt) => { sent.push(prompt); return true } })
  assert.equal(outcome.dispatched, true)
  assert.deepEqual(outcome.pending, [])
  assert.equal(sent.length, 1)
  assert.match(sent[0], /A room member chose Bring to main/)
  assert.match(sent[0], /handoff A/)
  assert.equal(sideMainTurnPrompt([]), '')
})

test('Bring to main keeps the handoff queued until a busy parent settles', () => {
  let calls = 0
  const busy = dispatchSideContexts({ contexts: ['handoff B'], busy: true, sendTurn: () => { calls += 1; return true } })
  assert.equal(busy.dispatched, false)
  assert.deepEqual(busy.pending, ['handoff B'])
  assert.equal(calls, 0)

  const refused = dispatchSideContexts({ contexts: busy.pending, busy: false, sendTurn: () => false })
  assert.equal(refused.dispatched, false)
  assert.deepEqual(refused.pending, ['handoff B'])

  const settled = dispatchSideContexts({ contexts: refused.pending, busy: false, sendTurn: () => true })
  assert.equal(settled.dispatched, true)
  assert.deepEqual(settled.pending, [])
})

test('bridge wiring derives side execution settings from the live parent', () => {
  const start = bridgeSource.indexOf("event: 'term-open'")
  const end = bridgeSource.indexOf("event: 'term-close'", start)
  const handler = bridgeSource.slice(start, end)
  assert.match(handler, /runtime = parent\.runtime \|\| runtime/)
  assert.match(handler, /mode: parent\?\.mode \|\| payload\.mode/)
  assert.match(handler, /model: parent\?\.model \|\| payload\.model/)
  assert.match(handler, /provider: runtime === 'claude' \? \(parent\?\.provider \|\| payload\.provider \|\| undefined\) : undefined/)
  assert.match(handler, /cwd: parent \? \(parent\.cwd \|\| process\.cwd\(\)\) : undefined/)
  assert.match(handler, /rolePrompt: sideParent \? SIDE_ROLE_PROMPT : undefined/)
})

test('bridge persists side metadata, dispatches explicit handoffs, and cascades main close', () => {
  assert.match(bridgeSource, /sideParent: s\.sideParent/)
  assert.match(bridgeSource, /sideParent: entry\.sideParent, sideTask: entry\.sideTask/)
  assert.match(bridgeSource, /branchLineage: entry\.branchLineage/)
  assert.match(bridgeSource, /pendingSideContexts: entry\.pendingSideContexts/)
  assert.match(bridgeSource, /event: 'side-handback-request'/)
  assert.match(bridgeSource, /parent\.pendingSideContexts = appendSideContext\(parent\.pendingSideContexts, context\)/)
  assert.match(bridgeSource, /schedulePendingSideContexts\(parent\)/)
  assert.match(bridgeSource, /schedulePendingSideContexts\(entry\)/)
  assert.match(bridgeSource, /ce\.spawnedBy === id \|\| ce\.sideParent === id/)
})
