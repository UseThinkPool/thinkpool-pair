// usage-report.test.mjs — /usage and /credits emit every line with its OWN cid, per runtime.
//
// The room client dedupes transcript events by cid (live: room.jsx "already shown
// optimistically"; replay: seedStruct.js emitted-set). Lines sharing the typed command's
// cid therefore render once at most — the exact bug behind "I can't see the 5h / weekly /
// Fable meters" (2026-10-07). These tests pin the sequence and the cid uniqueness.
import test from 'node:test'
import assert from 'node:assert/strict'
import { usageReport, creditsReport, HERMES_METERS_LINE } from './usage-report.mjs'

const capture = () => {
  const lines = []
  const ctlLine = (text, details = {}) => lines.push({ text, cid: details.cid ?? 'TYPED' })
  return { lines, ctlLine }
}
let n = 0
const newCid = () => `cid-${++n}`
const claudeLog = [{ kind: 'result', model: 'claude-fable-5-1', costUsd: 0.1, usage: { input_tokens: 1000, output_tokens: 200 } }]
const inH = (h) => Math.floor(Date.now() / 1000) + h * 3600
const SDK = { status: 'allowed', rateLimitType: 'five_hour', resetsAt: inH(2), unifiedWindows: { five_hour: { utilization: 0.39, resetsAt: inH(2) }, seven_day: { utilization: 0.07, resetsAt: inH(100) } } }

const distinct = (lines) => {
  const cids = lines.map((l) => l.cid)
  assert.equal(new Set(cids).size, cids.length, `every line needs its own cid: ${JSON.stringify(cids)}`)
  assert.ok(!cids.includes('TYPED'), 'no line may inherit the typed command cid')
}

test('claude /usage: token line, then plan meters from the SDK rate_limit_event, each on a fresh cid', async () => {
  const { lines, ctlLine } = capture()
  await usageReport({ runtime: 'claude', model: 'claude-fable-5-1', log: claudeLog, session: { rateLimit: SDK }, ctlLine, newCid })
  assert.equal(lines.length, 2)
  assert.equal(lines[0].text, 'usage · 1 turn · Fable 5.1: 1.0k in / 200 out · ~$0.10 est')
  assert.match(lines[1].text, /^plan · 5h: 39% · resets \d{2}:\d{2} \(\dh\d{2}m\) · week: 7% · resets [A-Z][a-z]{2} \d{2}:\d{2}$/)
  distinct(lines)
})

test('claude /usage: a nearly-reached limit adds the SDK warning line under the meters', async () => {
  const { lines, ctlLine } = capture()
  await usageReport({ runtime: 'claude', model: 'claude-fable-5-1', log: claudeLog, session: { rateLimit: { status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.93, resetsAt: inH(30) } }, ctlLine, newCid })
  assert.equal(lines.length, 3)
  assert.match(lines[1].text, /^plan · week: 93%/)
  assert.match(lines[2].text, /^Claude weekly limit nearly reached · 93% used/)
  distinct(lines)
})

test('claude /usage: before the first model response there is no snapshot, said plainly', async () => {
  const { lines, ctlLine } = capture()
  await usageReport({ runtime: 'claude', model: 'claude-fable-5-1', log: claudeLog, session: { rateLimit: null }, ctlLine, newCid })
  assert.equal(lines.length, 2)
  assert.match(lines[1].text, /^Claude plan limits · no rate-limit report from Claude yet/)
  distinct(lines)
})

test('codex /usage: thread usage, account totals, named-window limits and credits', async () => {
  const { lines, ctlLine } = capture()
  const session = {
    usageSnapshot: { context: { used: 63_782, max: 353_400 }, total: { input_tokens: 95_944_733, cached_input_tokens: 93_587_456, output_tokens: 127_484 } },
    accountUsage: async () => ({ usage: { summary: { lifetimeTokens: 8_476_364_928 } }, limits: { rateLimits: { planType: 'pro', primary: { usedPercent: 3, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 }, credits: { hasCredits: true, unlimited: false, balance: '17.94' } } } }),
  }
  await usageReport({ runtime: 'codex', model: 'gpt-5.3-codex', log: [], session, ctlLine, newCid })
  assert.equal(lines.length, 4)
  assert.match(lines[0].text, /^usage · .* · context 63\.8k\/353\.4k \(18%\)/)
  assert.equal(lines[1].text, 'Codex account usage · 8,476,364,928 lifetime tokens')
  assert.match(lines[2].text, /^Codex limits · 5h 3% · resets \d{2}:\d{2} · plan pro$/)
  assert.equal(lines[3].text, 'Codex credits · balance 17.94')
  distinct(lines)
})

test('codex /usage: a failed account read degrades to one honest line', async () => {
  const { lines, ctlLine } = capture()
  await usageReport({ runtime: 'codex', model: 'gpt-5.3-codex', log: [], session: { accountUsage: async () => { throw new Error('boom') } }, ctlLine, newCid })
  assert.deepEqual(lines.map((l) => l.text), ['usage · no completed Codex turn yet', 'Codex provider limits unavailable'])
  distinct(lines)
})

test('hermes /usage: lane tokens for the Nous model, no Claude gate, no Claude plan meters', async () => {
  const { lines, ctlLine } = capture()
  await usageReport({ runtime: 'hermes', model: 'openai/gpt-5.6-luna', log: [{ kind: 'result', model: 'openai/gpt-5.6-luna', usage: { input_tokens: 1200, output_tokens: 50 } }], session: { rateLimit: SDK }, ctlLine, newCid })
  assert.deepEqual(lines.map((l) => l.text), ['usage · 1 turn · openai/gpt-5.6-luna: 1.2k in / 50 out', HERMES_METERS_LINE], 'the host Claude subscription meters are not this lane\'s')
  distinct(lines)
})

test('claude /credits: SDK report then plan meters, distinct cids', async () => {
  const { lines, ctlLine } = capture()
  await creditsReport({ runtime: 'claude', session: { rateLimit: SDK }, ctlLine, newCid })
  assert.match(lines[0].text, /^Claude 5-hour limit · ok · 39% used/)
  assert.match(lines[1].text, /^plan · 5h: 39%/)
  distinct(lines)
})

test('codex /credits: balance only; other runtimes get the pointer line', async () => {
  const a = capture()
  await creditsReport({ runtime: 'codex', session: { accountUsage: async () => ({ limits: { rateLimits: { credits: { unlimited: true } } } }) }, ctlLine: a.ctlLine, newCid })
  assert.deepEqual(a.lines.map((l) => l.text), ['Codex credits · unlimited'])
  const b = capture()
  await creditsReport({ runtime: 'opencode', session: {}, ctlLine: b.ctlLine, newCid })
  assert.deepEqual(b.lines.map((l) => l.text), ['Credit balance is unavailable for this runtime; use /usage for provider limits'])
})
