import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// bridge.mjs executes on import, so pin the three live wiring points from source.
const source = readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
const claudeSource = readFileSync(new URL('./claude-session.mjs', import.meta.url), 'utf8')
const hermesSource = readFileSync(new URL('./hermes-session.mjs', import.meta.url), 'utf8')
const termOpenAt = source.indexOf("event: 'term-open'")
const termOpenEnd = source.indexOf("event: 'term-close'", termOpenAt)
const termOpenSource = source.slice(termOpenAt, termOpenEnd)
const modeAt = source.indexOf("event: 'code-mode'")
const modeEnd = source.indexOf("event: 'code-effort'", modeAt)
const modeSource = source.slice(modeAt, modeEnd)

test('fresh web structured terminals request lazy boot at the open boundary', () => {
  assert.ok(termOpenAt > 0 && termOpenEnd > termOpenAt, 'term-open handler is locatable')
  assert.match(termOpenSource, /openStructured\(\{[\s\S]+?id: payload\.id,[\s\S]+?defer: true,[\s\S]+?\}\)/)
})

test('the runtime policy may warm a missing session-derived catalog before the first turn', () => {
  assert.match(source, /lazy: shouldDeferStructuredRuntime\(\{ runtime, defer, cwd, flowSessionId, flowTaskKey, models: entry\.models \}\)/)
})

test('legacy code-open terminals use the same lazy boot policy', () => {
  assert.match(source, /event: 'code-open'[\s\S]{0,500}openStructured\(\{[^\n]+defer: true \}\)/)
})

test('restored idle warming is off unless explicitly opted in', () => {
  assert.match(source, /BACKGROUND_WARM_ENABLED = process\.env\.TP_BACKGROUND_WARM === '1'/)
  assert.match(source, /if \(BACKGROUND_WARM_ENABLED\) setTimeout\(\(\) => \{/)
  assert.doesNotMatch(source, /THINKPOOL_PAIR_ACCOUNT_CHILD[^\n]+background-warm/i)
})

test('cold-start timing begins at the actual lazy runtime launch', () => {
  assert.match(claudeSource, /let spawnT0 = null/)
  assert.match(claudeSource, /const runQuery = async \(\{ admitted = false \} = \{\}\) => \{\s+(?:if \(parking\) return false\s+)?if \(!started && !admitted && !admitColdStart\(\)\) return false\s+if \(spawnT0 == null\) spawnT0 = Date\.now\(\)/)
})

test('Hermes claims cold turns synchronously and an unaccepted turn gets an explicit close boundary', () => {
  assert.match(hermesSource, /const turnId = \+\+activeTurnId\s+\/\/[\s\S]{0,240}turnActive = true\s+promptChain =/)
  assert.match(source, /const accepted = s\.session\.sendTurn\(sendText[\s\S]{0,120}if \(accepted === false\)[\s\S]{0,900}if \(!deferHermesQueueEcho \|\| accepted === false\) echoYou\(\)[\s\S]{0,400}kind: 'error'/)
})

test('Hermes and Codex mode switches resolve already-visible cards with the shared permission semantics', () => {
  assert.ok(modeAt > 0 && modeEnd > modeAt, 'code-mode handler is locatable')
  assert.match(modeSource, /s\.runtime === 'codex' \|\| s\.runtime === 'hermes'/)
  assert.match(modeSource, /payload\.mode === 'bypassPermissions'\) allowPending\(s\)/)
  assert.match(modeSource, /payload\.mode === 'acceptEdits'\) acceptEditsPending\(s\)/)
  assert.match(modeSource, /payload\.mode === 'plan'\) drainPending\(s, \{ keepProfileOffers: true \}\)/)
})
