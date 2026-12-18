import test from 'node:test'
import assert from 'node:assert/strict'
import { CODEX_COMMAND_CATALOG, CODEX_COMMAND_EXCLUSIONS, CODEX_COMMAND_MATRIX, codexAccountUsageLine, codexCreditsReportLine, codexLimitReportLine, codexReviewTarget, isCodexCompactCommand } from './codex-commands.mjs'

test('Codex native catalog stays empty because the shared catalog owns safe room commands', () => {
  assert.deepEqual(CODEX_COMMAND_CATALOG, [])
})

test('matrix records every surfaced native or bridge command family', () => {
  for (const name of ['/compact', '/model', '/clear', '/usage', '/credits', '/fast', '/review']) {
    assert.equal(CODEX_COMMAND_MATRIX.find((entry) => entry.name === name)?.surface, true, name)
  }
  assert.ok(CODEX_COMMAND_EXCLUSIONS.some((entry) => /credentials|identity|account/i.test(entry)))
  assert.ok(CODEX_COMMAND_EXCLUSIONS.some((entry) => /review/i.test(entry)))
})

test('compact detection accepts only the native no-argument form', () => {
  assert.equal(isCodexCompactCommand('/compact'), true)
  assert.equal(isCodexCompactCommand('  /compact focus on implementation'), false)
  assert.equal(isCodexCompactCommand('/compaction'), false)
  assert.equal(isCodexCompactCommand('please /compact'), false)
})

test('review targets are explicit and detached review is never synthesized', () => {
  assert.deepEqual(codexReviewTarget('/review'), { type: 'uncommittedChanges' })
  assert.deepEqual(codexReviewTarget('/review base:main'), { type: 'baseBranch', branch: 'main' })
  assert.deepEqual(codexReviewTarget('/review commit:abcdef1'), { type: 'commit', sha: 'abcdef1' })
  assert.deepEqual(codexReviewTarget('/review focus on auth'), { type: 'custom', instructions: 'focus on auth' })
})

test('account reports expose totals and limits without identity', () => {
  const limits = { rateLimits: { primary: { usedPercent: 12, resetsAt: 2_000_000_000 }, credits: { hasCredits: true, unlimited: false, balance: '17.94' } } }
  assert.match(codexLimitReportLine(limits), /primary 12%/)
  // Real App Server shape: window lengths name the meters, resets render in local time
  // (fixed clock so the test is TZ-independent), the plan tier rides along, no identity.
  const now = new Date('2026-10-07T20:00:00Z')
  const sec = (iso) => Math.floor(new Date(iso).getTime() / 1000)
  const full = { rateLimits: { planType: 'pro',
    primary: { usedPercent: 3, windowDurationMins: 300, resetsAt: sec('2026-10-07T21:18:00Z') },
    secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: sec('2026-10-11T09:00:00Z') } } }
  const line = codexLimitReportLine(full, now)
  assert.match(line, /^Codex limits · 5h 3% · resets \d{2}:\d{2} · week 12% · resets \w{3} \d{2}:\d{2} · plan pro$/, line)
  assert.doesNotMatch(line, /primary|secondary|Z\b/)
  assert.equal(codexLimitReportLine({ rateLimits: { primary: { usedPercent: 3, resetsAt: sec('2026-10-07T19:00:00Z') } } }, now), 'Codex limits · primary 3%', 'a past reset is dropped, never printed')
  assert.equal(codexCreditsReportLine(limits), 'Codex credits · balance 17.94')
  assert.equal(codexAccountUsageLine({ summary: { lifetimeTokens: 12345 } }), 'Codex account usage · 12,345 lifetime tokens')
  assert.doesNotMatch(`${codexLimitReportLine(limits)} ${codexCreditsReportLine(limits)}`, /email|accountId|workspace/i)
})
