// plan-meters.test.mjs: /usage plan meters come from the SDK rate_limit_event only.
// Run with any TZ: every expectation derives its HH:MM from the same local clock.
import test from 'node:test'
import assert from 'node:assert/strict'
import * as meters from './plan-meters.mjs'
import { fmtReset, planLineFromRateLimit } from './plan-meters.mjs'

const NOW = new Date('2026-12-16T00:00:00Z')
const sec = (iso) => Math.floor(new Date(iso).getTime() / 1000)
const hhmm = (iso) => fmtReset(iso, NOW)

// Verbatim shape of a live rate_limit_info (2026-12-16), times shifted onto NOW.
const LIVE = {
  status: 'allowed', resetsAt: sec('2026-12-16T01:04:00Z'), rateLimitType: 'five_hour',
  overageStatus: 'allowed', isUsingOverage: false,
  unifiedWindows: {
    five_hour: { utilization: 0.78, resetsAt: sec('2026-12-16T01:04:00Z') },
    seven_day: { utilization: 0.18, resetsAt: sec('2026-12-22T11:00:00Z') },
  },
}

test('module exposes formatters only: no token reader, no network fetch', () => {
  assert.deepEqual(Object.keys(meters).sort(), ['fmtReset', 'planLineFromRateLimit'])
})

test('live SDK shape renders 5h + week with resets', () => {
  const line = planLineFromRateLimit(LIVE, NOW)
  assert.equal(line, `plan · 5h: 78% · resets ${hhmm('2026-12-16T01:04:00Z')} (1h04m) · week: 18% · resets ${hhmm('2026-12-22T11:00:00Z')}`)
})

test('top-level window is used when unifiedWindows is absent', () => {
  const line = planLineFromRateLimit({ status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.93, resetsAt: sec('2026-12-22T11:00:00Z') }, NOW)
  assert.equal(line, `plan · week: 93% · resets ${hhmm('2026-12-22T11:00:00Z')}`)
})

test('degraded inputs never invent a number', () => {
  assert.equal(planLineFromRateLimit(null, NOW), null)
  assert.equal(planLineFromRateLimit({ status: 'allowed' }, NOW), null)
  assert.equal(planLineFromRateLimit({ unifiedWindows: { five_hour: {} } }, NOW), null)
  assert.equal(planLineFromRateLimit({ unifiedWindows: { five_hour: { utilization: 0.4, resetsAt: sec('2026-12-15T20:00:00Z') } } }, NOW), 'plan · 5h: 40%', 'past reset dropped, percent kept')
})

test('extra usage and snapshot age are stated', () => {
  const stale = { ...LIVE, isUsingOverage: true, at: NOW.getTime() - 25 * 60000 }
  assert.match(planLineFromRateLimit(stale, NOW), / · using extra usage · as of 25m ago$/)
})

test('fmtReset: rounding, weekday beyond 20h, past/garbage → null', () => {
  assert.equal(fmtReset('2026-12-16T00:59:59.873Z', NOW), fmtReset('2026-12-16T01:00:00.355Z', NOW))
  assert.match(fmtReset('2026-12-22T11:00:00Z', NOW), /^[A-Z][a-z]{2} \d{2}:\d{2}$/)
  assert.equal(fmtReset('2026-12-15T08:00:00Z', NOW), null)
  assert.equal(fmtReset('garbage', NOW), null)
})
