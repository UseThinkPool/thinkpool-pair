import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  PROVIDER_USAGE_TIMEOUT_MS,
  PROVIDER_USAGE_GRACE_MS,
  AGY_USAGE_TIMEOUT_MS,
  PROVIDER_USAGE_STATES,
  antigravityWindowFromUsage,
  antigravityWindowsFromUsage,
  antigravityWindowLabel,
  answerUsageRequest,
  builtinClaudeSnapshots,
  byokProviderGroups,
  claudeUsageEnv,
  claudeUsedPct,
  claudeWindowsFromUsage,
  claudeSnapshotForPush,
  codexWindowsFromSnapshot,
  createProviderUsageReader,
  epochMs,
  hermesGatewayPython,
  hermesBalanceFromOutput,
  resetHermesRuntimeCache,
  sanitizeClaudeSnapshot,
  storeClaudeSnapshotIfNewer,
  pruneExpiredWindows,
  providersWithAnnouncedLabels,
  readClaudeUsageLive,
} from './provider-usage.mjs'
import { publicAccountPresence, PUBLIC_ACCOUNT_PRESENCE_FIELDS } from './account-presence.mjs'

const tmpStore = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-usage-')), 'claude.json')
const response = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
  json: async () => {
    if (body === '__bad_json__') throw new Error('bad json')
    return body
  },
})

test('Claude snapshot selection excludes BYOK lanes, keeps 1% at 1%, drops expired windows', () => {
  assert.equal(claudeUsedPct(0.01), 1)
  assert.equal(claudeUsedPct(1), 100)
  assert.equal(claudeUsedPct(0.78), 78)
  // Slightly over the limit is 100%, not a percent-scale flip to 1%.
  assert.equal(claudeUsedPct(1.02), 100)
  assert.equal(claudeUsedPct(0.6), 60)

  const now = Date.now()
  const fresh = builtinClaudeSnapshots([
    { runtime: 'claude', provider: null, session: { rateLimit: { at: now - 5000, unifiedWindows: { five_hour: { utilization: 0.01, resetsAt: Math.floor(now / 1000) + 3600 } } } } },
    { runtime: 'claude', provider: 'byok-zai', session: { rateLimit: { at: now, unifiedWindows: { five_hour: { utilization: 0.99, resetsAt: Math.floor(now / 1000) + 3600 } } } } },
    { runtime: 'codex', session: { rateLimit: { at: now, unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: Math.floor(now / 1000) + 3600 } } } } },
  ])
  assert.equal(fresh.length, 1)
  assert.equal(fresh[0].windows[0].usedPct, 1)

  const expired = sanitizeClaudeSnapshot({
    at: now - 1000,
    unifiedWindows: {
      five_hour: { utilization: 0.4, resetsAt: Math.floor((now - 60_000) / 1000) },
      seven_day: { utilization: 0.2, resetsAt: Math.floor((now + 86_400_000) / 1000) },
    },
  })
  assert.equal(expired.windows.length, 2)
})

test('Claude reader uses freshest child snapshot, keeps no_reading otherwise, persists across restart', async () => {
  const store = tmpStore()
  const now = Date.now()
  let current = now
  const snapshots = [
    sanitizeClaudeSnapshot({ at: now - 60_000, unifiedWindows: { five_hour: { utilization: 0.1, resetsAt: Math.floor(now / 1000) + 3600 } } }),
    sanitizeClaudeSnapshot({ at: now - 10_000, unifiedWindows: { five_hour: { utilization: 0.34, resetsAt: Math.floor(now / 1000) + 3600 }, seven_day: { utilization: 0.26, resetsAt: Math.floor(now / 1000) + 300_000 } } }),
    sanitizeClaudeSnapshot({ at: now - 5_000, unifiedWindows: { five_hour: { utilization: 0.9, resetsAt: Math.floor((now - 1000) / 1000) }, seven_day: { utilization: 0.55, resetsAt: Math.floor((now + 86_400_000) / 1000) } } }),
  ]
  const reader = createProviderUsageReader({
    now: () => current,
    claudeStore: store,
    enabledRuntimes: ['claude'],
    askClaudeSnapshots: async () => snapshots,
    providers: () => [],
  })
  const entries = await reader.read()
  const claude = entries.find((e) => e.id === 'claude')
  assert.equal(claude.state, PROVIDER_USAGE_STATES.OK)
  // Freshest snapshot (-5s) wins; its expired 5h window is dropped, weekly stays.
  assert.equal(claude.windows.length, 1)
  assert.equal(claude.windows[0].label, 'week')
  assert.equal(claude.windows[0].usedPct, 55)
  assert.equal(claude.readAt, now - 5_000)

  // A fresh reader after restart still has the persisted numbers and time.
  const restarted = createProviderUsageReader({
    now: () => now + 1000,
    claudeStore: store,
    enabledRuntimes: ['claude'],
    askClaudeSnapshots: async () => [],
    providers: () => [],
  })
  const after = (await restarted.read()).find((e) => e.id === 'claude')
  assert.equal(after.state, PROVIDER_USAGE_STATES.OK)
  assert.equal(after.windows[0].usedPct, 55)
  assert.equal(after.readAt, now - 5_000)

  // No snapshot and no persisted file: honest no_reading, never 0%.
  const empty = createProviderUsageReader({
    now: () => current,
    claudeStore: tmpStore(),
    enabledRuntimes: ['claude'],
    askClaudeSnapshots: async () => [],
    providers: () => [],
  })
  const none = (await empty.read()).find((e) => e.id === 'claude')
  assert.equal(none.state, PROVIDER_USAGE_STATES.NO_READING)
  assert.deepEqual(none.windows, [])
})

test('Codex labels windows by duration, renders only returned windows, and API-key logins are no_reading', () => {
  const now = Date.now()
  const windows = codexWindowsFromSnapshot({
    rateLimits: {
      primary: { usedPercent: 63, windowDurationMins: 10080, resetsAt: Math.floor(now / 1000) + 86_400 },
      secondary: { usedPercent: 41, windowDurationMins: 300, resetsAt: Math.floor(now / 1000) + 3600 },
    },
  }, now)
  assert.deepEqual(windows.map((w) => w.label), ['5h', 'week'])
  assert.deepEqual(windows.map((w) => w.usedPct), [41, 63])

  const onlyWeekly = codexWindowsFromSnapshot({
    rateLimits: { primary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: Math.floor(now / 1000) + 86_400 } },
  }, now)
  assert.deepEqual(onlyWeekly.map((w) => w.label), ['week'])
  assert.deepEqual(codexWindowsFromSnapshot({ rateLimits: null }, now), [])
  assert.deepEqual(codexWindowsFromSnapshot({
    rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: Math.floor((now - 1000) / 1000) } },
  }, now), [])
})

test('Antigravity checks login before usage, never runs usage when signed out, and takes lowest weekly remaining', async () => {
  const calls = []
  const signedOut = createProviderUsageReader({
    enabledRuntimes: ['agy'],
    providers: () => [],
    exec: async (command, args) => {
      calls.push([command, ...args])
      if (args.includes('--status')) { const err = new Error('exit 1'); err.code = 1; throw err }
      return '{}'
    },
  })
  const signed = (await signedOut.read()).find((e) => e.id === 'antigravity')
  assert.equal(signed.state, PROVIDER_USAGE_STATES.SIGNED_OUT)
  assert.equal(calls.some((c) => c.includes('usage')), false)

  const now = Date.now()
  const payload = {
    command: {
      data: {
        groups: [{
          buckets: [
            { window: 'weekly', remaining_fraction: 0.74, reset_time: new Date(now + 2 * 86_400_000).toISOString() },
            { window: 'weekly', remaining_fraction: 0.42, reset_time: new Date(now + 3 * 86_400_000).toISOString() },
            { window: 'daily', remaining_fraction: 0.11, reset_time: new Date(now + 3600_000).toISOString() },
          ],
        }],
      },
    },
  }
  const okCalls = []
  const okReader = createProviderUsageReader({
    enabledRuntimes: ['agy'],
    providers: () => [],
    exec: async (command, args) => {
      okCalls.push([command, ...args])
      if (args.includes('--status')) return 'signed in'
      return JSON.stringify(payload)
    },
  })
  const usage = (await okReader.read()).find((e) => e.id === 'antigravity')
  assert.equal(usage.state, PROVIDER_USAGE_STATES.OK)
  const weekWindow = usage.windows.find((w) => w.label === 'week')
  assert.equal(weekWindow.usedPct, 58) // 42% remaining -> 58% used
  assert.equal(weekWindow.remainingPct, undefined)
  const dayWindow = usage.windows.find((w) => w.label === 'day')
  assert.equal(dayWindow.usedPct, 89)
  assert.equal(okCalls[0].includes('login'), true)
  assert.equal(okCalls[1].includes('usage'), true)

  // An expired bucket is dropped; malformed usage output is unavailable.
  assert.equal(antigravityWindowFromUsage({ data: { groups: [{ buckets: [{ window: 'weekly', remaining_fraction: 0.5, reset_time: now - 60_000 }] }] } }, now), null)

  // A login-status timeout is unavailable, never signed_out; malformed usage is unavailable.
  const timeoutReader = createProviderUsageReader({
    enabledRuntimes: ['agy'],
    providers: () => [],
    exec: async () => { const err = new Error('timed out'); err.killed = true; throw err },
  })
  assert.equal((await timeoutReader.read())[0].state, PROVIDER_USAGE_STATES.UNAVAILABLE)
  const malformedReader = createProviderUsageReader({
    enabledRuntimes: ['agy'],
    providers: () => [],
    exec: async (command, args) => args.includes('--status') ? 'signed in' : 'not json',
  })
  assert.equal((await malformedReader.read())[0].state, PROVIDER_USAGE_STATES.UNAVAILABLE)
  // ENOENT (agy missing or unrunnable) is unavailable, not signed_out.
  const missingReader = createProviderUsageReader({
    enabledRuntimes: ['agy'],
    providers: () => [],
    exec: async () => { const err = new Error('spawn agy ENOENT'); err.code = 'ENOENT'; throw err },
  })
  assert.equal((await missingReader.read())[0].state, PROVIDER_USAGE_STATES.UNAVAILABLE)
  // Label comes from the bucket's own window, never hardcoded to week.
  assert.equal(antigravityWindowLabel('5h'), '5h')
  assert.equal(antigravityWindowLabel('weekly'), 'week')
  const fiveHour = antigravityWindowsFromUsage({
    data: { groups: [{ buckets: [{ window: '5h', remaining_fraction: 0.4, reset_time: new Date(now + 3600_000).toISOString() }] }] },
  }, now)
  assert.deepEqual(fiveHour.map((w) => [w.label, w.usedPct]), [['5h', 60]])
  assert.deepEqual(
    [1, 0.74, 0].map((fraction) => antigravityWindowsFromUsage({ data: { groups: [{ buckets: [{ window: 'weekly', remaining_fraction: fraction }] }] } }, now)[0].usedPct),
    [0, 26, 100],
  )
})

test('Hermes reads the account core output exactly, signed out vs balance vs malformed', async () => {
  assert.deepEqual(hermesBalanceFromOutput('noise\n__TP_USAGE__{"ok":true,"logged_in":false}\n'), { state: PROVIDER_USAGE_STATES.SIGNED_OUT })
  assert.deepEqual(
    hermesBalanceFromOutput('__TP_USAGE__{"ok":true,"logged_in":true,"balances":{"Total usable":19.5,"Subscription credits":12.0}}'),
    { state: PROVIDER_USAGE_STATES.OK, balance: { amountLeft: 19.5, currency: 'USD', label: 'Total usable' } },
  )
  assert.throws(() => hermesBalanceFromOutput('__TP_USAGE__not json'))
  assert.throws(() => hermesBalanceFromOutput('__TP_USAGE__{"ok":false}'))

  resetHermesRuntimeCache()
  const execCalls = []
  let failBalance = false
  let nowMs = 1_700_000_000_000
  const reader = createProviderUsageReader({
    now: () => nowMs,
    enabledRuntimes: ['thinkpool'],
    providers: () => [],
    exec: async (command, args, options) => {
      execCalls.push({ command, args, env: options?.env })
      if (args[0] === '--version') return 'Hermes Agent v0.19.0\nInstall directory: /opt/hermes\n'
      if (args[0] === 'config') return 'Config: /home/max/.hermes/profiles/thinkpool/config.yaml\nModel: {"provider": "nous", "model": "x"}\n'
      if (failBalance) throw new Error('balance failed')
      return '__TP_USAGE__{"ok":true,"logged_in":true,"balances":{"Total usable":19.5}}'
    },
  })
  const hermes = (await reader.read()).find((e) => e.id === 'hermes')
  assert.equal(hermes.state, PROVIDER_USAGE_STATES.OK)
  assert.equal(hermes.balance.amountLeft, 19.5)
  const pythonCall = execCalls.find((c) => c.command === '/opt/hermes/venv/bin/python')
  assert.equal(pythonCall.env.HERMES_HOME, '/home/max/.hermes/profiles/thinkpool')
  assert.equal('API_KEY' in pythonCall.env, false)
  assert.equal('ANTHROPIC_AUTH_TOKEN' in pythonCall.env, false)
  // Second read reuses the resolved install/profile (no extra --version/config calls).
  const afterFirst = execCalls.length
  nowMs += 61_000
  await reader.read()
  assert.equal(execCalls.length, afterFirst + 1)
  // A failed balance read invalidates the cache; the next read resolves again.
  failBalance = true
  nowMs += 61_000
  await reader.read()
  failBalance = false
  nowMs += 61_000
  await reader.read()
  assert.ok(execCalls.slice(afterFirst).filter((c) => c.args?.[0] === '--version').length >= 1)
})

test('OpenRouter BYOK: exact hostname only, credits and key independent, no limit omits budget, duplicate labels get last 4', async () => {
  const provider = (id, name, baseUrl, key) => ({ id, name, baseUrl, model: 'm', key })
  const groups = byokProviderGroups([
    provider('a', 'DeepSeek Chat', 'https://openrouter.ai/api/v1', 'sk-or-secret-abcd'),
    provider('b', 'DeepSeek Cheap', 'https://openrouter.ai/api/v1', 'sk-or-secret-abcd'),
    provider('c', 'Z.ai GLM', 'https://api.z.ai/api/anthropic', 'zai-secret-9999'),
    provider('d', 'Evil', 'https://openrouter.ai.evil.example/api/v1', 'evil-secret-7777'),
    provider('e', 'OpenRouter Two', 'https://openrouter.ai:443/api/v1', 'sk-or-other-1234'),
  ])
  assert.equal(groups.length, 4)
  assert.equal(groups[0].label, 'OpenRouter abcd')
  assert.equal(groups[1].openrouter, false)
  assert.equal(groups[2].openrouter, false)
  assert.equal(groups[3].label, 'OpenRouter 1234')

  const calls = []
  const fetchImpl = async (url, options) => {
    calls.push({ url, options })
    if (url.endsWith('/credits')) return response(200, { data: { total_credits: 25, total_usage: 6.6 } })
    return response(200, { data: { limit: 25, usage: 5.75, limit_remaining: 19.25, limit_reset: 'monthly' } })
  }
  const reader = createProviderUsageReader({
    now: () => 1_700_000_000_000,
    timeoutMs: 4000,
    fetchImpl,
    enabledRuntimes: [],
    providers: () => [provider('or1', 'DeepSeek Chat', 'https://openrouter.ai/api/v1', 'sk-or-secret-abcd')],
    codexLimits: async () => null,
  })
  const [entry] = await reader.read()
  assert.equal(entry.id.startsWith('byok:'), true)
  assert.equal(entry.name, 'OpenRouter')
  assert.equal(entry.sub, 'Connected API Key')
  assert.equal(entry.state, PROVIDER_USAGE_STATES.OK)
  assert.equal(entry.creditsLeft, 18.4)
  assert.deepEqual(entry.budget, { amountLeft: 19.25, limit: 25, period: 'monthly' })
  assert.equal(calls.length, 2)
  assert.ok(calls.every((c) => c.url.startsWith('https://openrouter.ai/api/v1/')))
  assert.ok(calls.every((c) => c.options.redirect === 'error'))
  const serialized = JSON.stringify(entry)
  assert.equal(serialized.includes('sk-or-secret-abcd'), false)
  assert.equal(serialized.includes('https://'), false)
  assert.equal(serialized.includes('@'), false)

  // No limit set: budget is omitted entirely.
  const noLimitReader = createProviderUsageReader({
    now: () => 1_700_000_000_000,
    fetchImpl: async (url) => url.endsWith('/credits')
      ? response(200, { data: { total_credits: 10, total_usage: 2 } })
      : response(200, { data: { limit: null, usage: 3 } }),
    enabledRuntimes: [],
    providers: () => [provider('or2', 'Key', 'https://openrouter.ai/api/v1', 'sk-or-2')],
  })
  const noLimit = (await noLimitReader.read())[0]
  assert.equal(noLimit.state, PROVIDER_USAGE_STATES.OK)
  assert.equal(noLimit.creditsLeft, 8)
  assert.equal(noLimit.budget, undefined)

  // /credits refused but /key working keeps the budget.
  const partialReader = createProviderUsageReader({
    now: () => 1_700_000_000_000,
    fetchImpl: async (url) => url.endsWith('/credits')
      ? response(500, {})
      : response(200, { data: { limit: 20, limit_remaining: 15, limit_reset: 'weekly' } }),
    enabledRuntimes: [],
    providers: () => [provider('or3', 'Key', 'https://openrouter.ai/api/v1', 'sk-or-3')],
  })
  const partial = (await partialReader.read())[0]
  assert.equal(partial.state, PROVIDER_USAGE_STATES.OK)
  assert.equal(partial.creditsLeft, undefined)
  assert.deepEqual(partial.budget, { amountLeft: 15, limit: 20, period: 'weekly' })
})

test('look-alike hostname is never sent the key and is unsupported; malformed body is unavailable', async () => {
  const calls = []
  const reader = createProviderUsageReader({
    now: () => 1_700_000_000_000,
    fetchImpl: async (url, options) => { calls.push([url, options]); return response(200, {}) },
    enabledRuntimes: [],
    providers: () => [{ id: 'x', name: 'OpenRouter', baseUrl: 'https://openrouter.ai.attacker.test/api/v1', key: 'sk-secret-xyz9' }],
  })
  const [entry] = await reader.read()
  assert.equal(entry.state, PROVIDER_USAGE_STATES.UNSUPPORTED)
  assert.equal(calls.length, 0)

  const bad = createProviderUsageReader({
    now: () => 1_700_000_000_000,
    fetchImpl: async () => response(200, '__bad_json__'),
    enabledRuntimes: [],
    providers: () => [{ id: 'or', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', key: 'sk-or-1' }],
  })
  const [malformed] = await bad.read()
  assert.equal(malformed.state, PROVIDER_USAGE_STATES.UNAVAILABLE)
})

test('429 retry-after is honored and a failed read keeps the last good values with original read time', async () => {
  let t = 1_700_000_000_000
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    if (calls <= 2) return response(200, { data: { total_credits: 20, total_usage: 4 } })
    return response(429, {}, { 'retry-after': '120' })
  }
  const reader = createProviderUsageReader({
    now: () => t,
    cacheMs: 60_000,
    fetchImpl,
    enabledRuntimes: [],
    providers: () => [{ id: 'or', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', key: 'sk-or-1' }],
  })
  const first = (await reader.read())[0]
  assert.equal(first.state, PROVIDER_USAGE_STATES.OK)
  assert.equal(first.creditsLeft, 16)

  // After the 60s cache expires, the read fails with 429 retry-after 120s.
  t += 61_000
  const second = (await reader.read())[0]
  assert.equal(second.state, PROVIDER_USAGE_STATES.UNAVAILABLE)
  assert.equal(second.creditsLeft, 16)
  assert.equal(second.readAt, first.readAt)
  const callsAfter429 = calls

  // Before retry-after passes, no provider call is made.
  t += 60_000
  const third = (await reader.read())[0]
  assert.equal(third.state, PROVIDER_USAGE_STATES.UNAVAILABLE)
  assert.equal(calls, callsAfter429)
  assert.equal(third.creditsLeft, 16)
})

test('one provider timeout never blanks the others; shared in-flight reads collapse', async () => {
  let t = 1_700_000_000_000
  let hermesCalls = 0
  const reader = createProviderUsageReader({
    now: () => t,
    timeoutMs: 30,
    enabledRuntimes: ['claude', 'thinkpool'],
    providers: () => [],
    claudeStore: tmpStore(),
    askClaudeSnapshots: async () => [sanitizeClaudeSnapshot({ at: 1_699_999_999_000, unifiedWindows: { five_hour: { utilization: 0.2, resetsAt: Math.floor((t + 3600_000) / 1000) } } })],
    readHermes: async () => {
      hermesCalls += 1
      await new Promise((resolve) => setTimeout(resolve, 5))
      return { state: PROVIDER_USAGE_STATES.SIGNED_OUT }
    },
    // Codex hangs past the per-provider timeout.
    codexLimits: async () => { await new Promise((resolve) => setTimeout(resolve, 100)); return null },
  })
  const readerWithCodex = createProviderUsageReader({
    now: () => t,
    timeoutMs: 30,
    enabledRuntimes: ['claude', 'codex', 'thinkpool'],
    providers: () => [],
    claudeStore: tmpStore(),
    askClaudeSnapshots: async () => [sanitizeClaudeSnapshot({ at: 1_699_999_999_000, unifiedWindows: { five_hour: { utilization: 0.2, resetsAt: Math.floor((t + 3600_000) / 1000) } } })],
    readHermes: async () => {
      hermesCalls += 1
      await new Promise((resolve) => setTimeout(resolve, 5))
      return { state: PROVIDER_USAGE_STATES.SIGNED_OUT }
    },
    codexLimits: async () => { await new Promise((resolve) => setTimeout(resolve, 100)); return null },
  })
  const [a, b] = await Promise.all([readerWithCodex.read(), readerWithCodex.read()])
  assert.equal(hermesCalls, 1) // in-flight shared
  assert.deepEqual(a.map((e) => e.id).sort(), ['claude', 'codex', 'hermes'])
  assert.equal(a.find((e) => e.id === 'claude').state, PROVIDER_USAGE_STATES.OK)
  assert.equal(a.find((e) => e.id === 'hermes').state, PROVIDER_USAGE_STATES.SIGNED_OUT)
  assert.equal(a.find((e) => e.id === 'codex').state, PROVIDER_USAGE_STATES.UNAVAILABLE)
  assert.deepEqual(a, b)
  assert.ok(PROVIDER_USAGE_TIMEOUT_MS < 9000)
})

test('disabled runtimes are omitted; Hermes is enabled via cmd "thinkpool"', async () => {
  const reader = createProviderUsageReader({
    now: () => 1_700_000_000_000,
    enabledRuntimes: ['thinkpool'],
    providers: () => [],
    readHermes: async () => ({ state: PROVIDER_USAGE_STATES.SIGNED_OUT }),
  })
  const entries = await reader.read()
  assert.deepEqual(entries.map((e) => e.id), ['hermes'])
})

test('usage RPC answers only the matching bridgeId and carries no secrets; public presence omits the capability field', async () => {
  const secret = 'sk-or-super-secret-9876'
  const readUsage = async () => [{
    id: 'byok:abc', kind: 'byok', name: 'OpenRouter', sub: 'Connected API Key',
    state: 'ok', readAt: 1_700_000_000_000, creditsLeft: 3, budget: { amountLeft: 2, limit: 5 },
  }]
  const wrong = await answerUsageRequest({ ownBridgeId: 'bridge-a', payload: { nonce: 'n1', bridgeId: 'bridge-b' }, readUsage })
  assert.equal(wrong, null)
  const missing = await answerUsageRequest({ ownBridgeId: 'bridge-a', payload: { nonce: 'n1' }, readUsage })
  assert.equal(missing, null)
  const ok = await answerUsageRequest({ ownBridgeId: 'bridge-a', payload: { nonce: 'n1', bridgeId: 'bridge-a' }, readUsage })
  assert.equal(ok.ok, true)
  assert.equal(ok.bridgeId, 'bridge-a')
  assert.equal(ok.providers[0].creditsLeft, 3)
  const serialized = JSON.stringify(ok)
  for (const forbidden of [secret, 'https://', 'http://', '@', 'baseUrl', 'apiKey', 'error']) {
    assert.equal(serialized.includes(forbidden), false, `reply must not contain ${forbidden}`)
  }

  // The support advertisement is private-only: publicAccountPresence is an allowlist.
  assert.equal(PUBLIC_ACCOUNT_PRESENCE_FIELDS.includes('usage'), false)
  const publicMeta = publicAccountPresence({ name: 'host', bridgeId: 'bridge-a', usage: true, ts: 1 })
  assert.deepEqual(publicMeta, { name: 'host', bridgeId: 'bridge-a', ts: 1 })
})

test('epoch parsing accepts seconds, milliseconds and ISO strings', () => {
  assert.equal(epochMs(1_700_000_000), 1_700_000_000_000)
  assert.equal(epochMs(1_700_000_000_000), 1_700_000_000_000)
  assert.equal(epochMs('2026-12-22T10:00:00Z'), Date.parse('2026-12-22T10:00:00Z'))
  assert.equal(epochMs('monthly'), null)
})

test('Claude never replaces a newer stored snapshot with an older live lane', async () => {
  const store = tmpStore()
  const now = Date.now()
  const stored = sanitizeClaudeSnapshot({
    at: now - 60_000,
    unifiedWindows: { five_hour: { utilization: 0.8, resetsAt: Math.floor((now + 3600_000) / 1000) } },
  })
  assert.equal(storeClaudeSnapshotIfNewer(stored, store), true)
  const reader = createProviderUsageReader({
    now: () => now,
    claudeStore: store,
    enabledRuntimes: ['claude'],
    providers: () => [],
    askClaudeSnapshots: async () => [sanitizeClaudeSnapshot({
      at: now - 5 * 3600_000,
      unifiedWindows: { five_hour: { utilization: 0.1, resetsAt: Math.floor((now + 3600_000) / 1000) } },
    })],
  })
  const claude = (await reader.read()).find((e) => e.id === 'claude')
  assert.equal(claude.windows[0].usedPct, 80)
  assert.equal(claude.readAt, now - 60_000)
  assert.equal(storeClaudeSnapshotIfNewer(sanitizeClaudeSnapshot({
    at: now - 10 * 3600_000,
    unifiedWindows: { five_hour: { utilization: 0.1 } },
  }), store), false)
})

test('Codex signed out is detected by its own login status, not error text', async () => {
  const execCalls = []
  const signedOut = createProviderUsageReader({
    now: () => 1_700_000_000_000,
    enabledRuntimes: ['codex'],
    providers: () => [],
    codexLimits: async () => { throw new Error('should not read limits while signed out') },
    exec: async (command, args) => {
      execCalls.push([command, ...args])
      const err = new Error('Not logged in')
      err.code = 1
      throw err
    },
  })
  assert.equal((await signedOut.read())[0].state, PROVIDER_USAGE_STATES.SIGNED_OUT)
  assert.deepEqual(execCalls[0], ['codex', 'login', 'status'])

  const missing = createProviderUsageReader({
    now: () => 1_700_000_000_000,
    enabledRuntimes: ['codex'],
    providers: () => [],
    codexLimits: async () => null,
    exec: async () => { const err = new Error('spawn codex ENOENT'); err.code = 'ENOENT'; throw err },
  })
  assert.equal((await missing.read())[0].state, PROVIDER_USAGE_STATES.UNAVAILABLE)

  const signedIn = createProviderUsageReader({
    now: () => 1_700_000_000_000,
    enabledRuntimes: ['codex'],
    providers: () => [],
    exec: async () => 'Logged in using ChatGPT',
    codexLimits: async () => ({ rateLimits: { primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1_700_003_600 } } }),
  })
  const entry = (await signedIn.read())[0]
  assert.equal(entry.state, PROVIDER_USAGE_STATES.OK)
  assert.equal(entry.windows[0].usedPct, 20)
})

test('expired windows are pruned on the bridge when a cached or last-good value is returned', async () => {
  let t = 1_700_000_000_000
  let fail = false
  const reader = createProviderUsageReader({
    now: () => t,
    cacheMs: 20_000,
    enabledRuntimes: ['codex'],
    providers: () => [],
    exec: async () => 'Logged in using ChatGPT',
    codexLimits: async () => {
      if (fail) throw new Error('limits failed')
      return { rateLimits: { primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: Math.floor((t + 5000) / 1000) } } }
    },
  })
  const first = (await reader.read())[0]
  assert.equal(first.state, PROVIDER_USAGE_STATES.OK)
  assert.equal(first.windows[0].usedPct, 42)

  // Cached read after the reset dropped the window and became no_reading.
  t += 7000
  const expiredCached = (await reader.read())[0]
  assert.equal(expiredCached.state, PROVIDER_USAGE_STATES.NO_READING)
  assert.equal(expiredCached.windows, undefined)

  // Last good returned after a failure is pruned the same way.
  const good = pruneExpiredWindows({ id: 'x', state: 'ok', windows: [{ label: '5h', usedPct: 42, resetsAt: t - 1 }] }, t)
  assert.equal(good.state, PROVIDER_USAGE_STATES.NO_READING)
  assert.equal(good.windows, undefined)
  fail = true
  t += 15_000
  const failed = (await reader.read())[0]
  assert.equal(failed.state, PROVIDER_USAGE_STATES.NO_READING)
})

test('BYOK names: provider field, exact OpenRouter host, full saved name, and Local model for keyless localhost', async () => {
  const groups = byokProviderGroups([
    { id: 'a', name: 'Work laptop key', provider: 'Laptop Z.ai', baseUrl: 'https://api.z.ai/api/anthropic', key: 'z1' },
    { id: 'b', name: 'Work laptop key', baseUrl: 'https://api.deepseek.com/anthropic', key: 'd1' },
    { id: 'c', name: 'DeepSeek Chat', baseUrl: 'https://openrouter.ai/api/v1', key: 'or1' },
    { id: 'd', name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234', key: '' },
  ])
  assert.deepEqual(groups.map((g) => g.label), ['Laptop Z.ai', 'Work laptop key', 'OpenRouter', 'LM Studio'])
  assert.equal(groups[3].local, true)
  const reader = createProviderUsageReader({
    now: () => 1_700_000_000_000,
    enabledRuntimes: [],
    providers: () => [
      { id: 'd', name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234', key: '' },
    ],
  })
  const local = (await reader.read())[0]
  assert.equal(local.sub, 'Local model')
  assert.equal(local.state, PROVIDER_USAGE_STATES.UNSUPPORTED)
})

test('Hermes resolves install and profile in parallel, caches them, and reports timings', async () => {
  resetHermesRuntimeCache()
  let resolveVersion
  let resolveConfig
  const calls = []
  const timings = []
  const reader = createProviderUsageReader({
    now: () => 1_700_000_000_000,
    enabledRuntimes: ['thinkpool'],
    providers: () => [],
    onTiming: (timing) => timings.push(timing),
    exec: (command, args) => {
      calls.push([command, ...args])
      if (args[0] === '--version') return new Promise((resolve) => { resolveVersion = resolve })
      if (args[0] === 'config') return new Promise((resolve) => { resolveConfig = resolve })
      return Promise.resolve('__TP_USAGE__{"ok":true,"logged_in":true,"balances":{"Total usable":19.5}}')
    },
  })
  const pending = reader.read()
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(typeof resolveVersion, 'function', 'version probe started')
  assert.equal(typeof resolveConfig, 'function', 'config probe started in parallel')
  resolveVersion('Hermes Agent v0.19.0\nInstall directory: /opt/hermes\n')
  resolveConfig('Config: /home/max/.hermes/profiles/thinkpool/config.yaml\nModel: {"provider": "nous", "model": "x"}\n')
  const entry = (await pending)[0]
  assert.equal(entry.state, PROVIDER_USAGE_STATES.OK)
  assert.equal(timings.length, 1)
  assert.equal(timings[0].id, 'hermes')
  assert.equal(timings[0].state, 'ok')
  assert.equal(typeof timings[0].ms, 'number')
})

test('rate_limit_event snapshots are pushed for built-in Claude lanes only', () => {
  const now = Date.now()
  const info = { at: now, unifiedWindows: { five_hour: { utilization: 0.42, resetsAt: Math.floor((now + 3600_000) / 1000) } } }
  const builtin = claudeSnapshotForPush('claude', null, info)
  assert.equal(builtin.t, 'usage-claude-snapshot')
  assert.equal(builtin.snapshot.windows[0].usedPct, 42)
  assert.equal(claudeSnapshotForPush('claude', 'anthropic', info).t, 'usage-claude-snapshot')
  assert.equal(claudeSnapshotForPush('claude', 'byok-zai', info), null)
  assert.equal(claudeSnapshotForPush('codex', null, info), null)
})

test('BYOK labels use the bridge projection when present and fall back to the row provider', () => {
  const rows = [
    { id: 'k1', name: 'My chat key', baseUrl: 'https://api.deepseek.com/anthropic', key: 'k' },
    { id: 'k2', name: 'GLM 5.2', baseUrl: 'https://api.z.ai/api/anthropic', key: 'k' },
    { id: 'k3', name: 'Saved name', provider: 'Row label', baseUrl: 'https://api.example.test/anthropic', key: 'k' },
  ]
  const withProjection = providersWithAnnouncedLabels(rows, [
    { id: 'k1', name: 'My chat key', provider: 'DeepSeek' },
    { id: 'k2', name: 'GLM 5.2', provider: 'z.ai' },
    { id: 'k3', name: 'Saved name', provider: 'Projected label' },
  ])
  assert.deepEqual(byokProviderGroups(withProjection).map((g) => g.label), ['DeepSeek', 'z.ai', 'Projected label'])
  // Projection without provider labels: raw row provider when present, else the saved name.
  const withoutProjection = providersWithAnnouncedLabels(rows, [
    { id: 'k1', name: 'My chat key' },
    { id: 'k2', name: 'GLM 5.2' },
    { id: 'k3', name: 'Saved name' },
  ])
  assert.deepEqual(byokProviderGroups(withoutProjection).map((g) => g.label), ['My chat key', 'GLM 5.2', 'Row label'])
})

// Shape captured live 2026-12-22 from SDK 0.3.354 (0..100 percentages, ISO resets).
const liveUsage = (fiveHour, week) => ({
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: fiveHour, utilization_precise: 24.3, resets_at: '2026-12-22T23:30:00+00:00' },
    seven_day: { utilization: week, resets_at: '2026-12-29T09:00:00+00:00' },
    seven_day_opus: null,
  },
})

test('live Claude usage reads 0..100 percentages and keeps 1% at 1%', () => {
  assert.deepEqual(claudeWindowsFromUsage(liveUsage(25, 1)), [
    { label: '5h', usedPct: 25, resetsAt: Date.parse('2026-12-22T23:30:00Z') },
    { label: 'week', usedPct: 1, resetsAt: Date.parse('2026-12-29T09:00:00Z') },
  ])
  // A long-lived token or API key: no plan limits, never an invented 0%.
  assert.deepEqual(claudeWindowsFromUsage({ rate_limits_available: false, rate_limits: null }), [])
  assert.deepEqual(claudeWindowsFromUsage(null), [])
})

test('live Claude read sends no prompt, loads no settings and always closes', async () => {
  let options = null
  let turns = 0
  let closed = 0
  const loadQuery = async () => ({ prompt, options: given }) => {
    options = given
    void (async () => { for await (const _ of prompt) turns += 1 })()
    return {
      async * [Symbol.asyncIterator] () {},
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async (opts) => {
        assert.deepEqual(opts, { skipBehaviors: true })
        return liveUsage(25, 17)
      },
      close: () => { closed += 1 },
    }
  }
  const reading = await readClaudeUsageLive({ loadQuery, now: () => 1000 })
  assert.equal(reading.at, 1000)
  assert.deepEqual(reading.windows.map((w) => w.usedPct), [25, 17])
  assert.equal(turns, 0)
  assert.equal(closed, 1)
  assert.deepEqual(options.settingSources, [])
  assert.deepEqual(options.tools, [])
  assert.equal(options.persistSession, false)
})

test('live Claude read returns null on a hang, a failure or an SDK without the request, and closes', async () => {
  let closed = 0
  const session = (extra) => async () => () => ({ async * [Symbol.asyncIterator] () {}, close: () => { closed += 1 }, ...extra })
  const ask = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'
  assert.equal(await readClaudeUsageLive({ timeoutMs: 20, loadQuery: session({ [ask]: () => new Promise(() => {}) }) }), null)
  assert.equal(await readClaudeUsageLive({ loadQuery: session({ [ask]: async () => { throw new Error('gone') } }) }), null)
  assert.equal(await readClaudeUsageLive({ loadQuery: session({}) }), null)
  assert.equal(closed, 3)
  assert.equal(await readClaudeUsageLive({ loadQuery: async () => { throw new Error('no sdk') } }), null)
})

test('live Claude env drops provider keys and uses the usage-only sign-in when present', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-usage-env-'))
  const env = { HOME: '/h', TP_PAIR_ROOT: root, ANTHROPIC_BASE_URL: 'x', ANTHROPIC_AUTH_TOKEN: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'x', CLAUDECODE: '1', CLAUDE_CONFIG_DIR: '/own' }
  assert.deepEqual(claudeUsageEnv(env), { HOME: '/h', TP_PAIR_ROOT: root, CLAUDE_CONFIG_DIR: '/own' })
  fs.mkdirSync(path.join(root, 'claude-usage'))
  fs.writeFileSync(path.join(root, 'claude-usage', '.claude.json'), '{}')
  assert.equal(claudeUsageEnv(env).CLAUDE_CONFIG_DIR, path.join(root, 'claude-usage'))
})

test('the Claude card prefers the live reading, saves it, and falls back when it fails', async () => {
  const store = tmpStore()
  const now = Date.now()
  const win = (usedPct) => [{ label: '5h', usedPct, resetsAt: now + 3600_000 }]
  const make = (readClaudeLive) => createProviderUsageReader({
    now: () => now,
    claudeStore: store,
    enabledRuntimes: ['claude'],
    providers: () => [],
    askClaudeSnapshots: async () => [{ at: now - 60_000, windows: win(10) }],
    readClaudeLive,
  })
  const live = (await make(async () => ({ at: now, windows: win(25) })).read())[0]
  assert.equal(live.windows[0].usedPct, 25)
  assert.equal(live.readAt, now)
  // Next bridge start, live read unavailable: the saved reading still shows.
  const saved = (await make(async () => { throw new Error('offline') }).read())[0]
  assert.equal(saved.state, PROVIDER_USAGE_STATES.OK)
  assert.equal(saved.windows[0].usedPct, 25)
})

test('a slow Antigravity never holds the answer: pending first, then the number', async () => {
  const usage = JSON.stringify({ data: { groups: [{ buckets: [{ window: 'weekly', remaining_fraction: 0.73 }] }] } })
  let t = 1_700_000_000_000
  let slowMs = 60
  let usageCalls = 0
  const reader = createProviderUsageReader({
    now: () => t,
    timeoutMs: 20, // the shared limit it used to lose to
    agyTimeoutMs: 1000,
    graceMs: 15,
    enabledRuntimes: ['agy', 'thinkpool'],
    providers: () => [],
    readHermes: async () => ({ state: PROVIDER_USAGE_STATES.SIGNED_OUT }),
    exec: async (_command, args, options) => {
      assert.equal(options.timeout, 1000)
      if (args.includes('--status')) return 'signed in'
      usageCalls += 1
      await new Promise((resolve) => setTimeout(resolve, slowMs))
      return usage
    },
  })
  const agy = async () => (await reader.read()).find((e) => e.id === 'antigravity')
  const first = await reader.read()
  assert.equal(first.find((e) => e.id === 'hermes').state, PROVIDER_USAGE_STATES.SIGNED_OUT)
  assert.equal(first.find((e) => e.id === 'antigravity').pending, true)
  assert.equal(first.find((e) => e.id === 'hermes').pending, undefined)
  await new Promise((resolve) => setTimeout(resolve, 80))
  const done = await agy()
  assert.equal(done.state, PROVIDER_USAGE_STATES.OK)
  assert.equal(done.windows[0].usedPct, 27)
  assert.equal(done.pending, undefined)
  assert.equal(usageCalls, 1, 'the repeat request picks up the same read')

  // Later refresh: the last number stays while the slow read runs.
  t += 61_000
  slowMs = 60
  const refreshing = await agy()
  assert.equal(refreshing.pending, true)
  assert.equal(refreshing.windows[0].usedPct, 27)
  await new Promise((resolve) => setTimeout(resolve, 80))
})

test('Antigravity that never answers ends as unavailable, not pending forever', async () => {
  const reader = createProviderUsageReader({
    agyTimeoutMs: 30, graceMs: 10, enabledRuntimes: ['agy'], providers: () => [],
    exec: () => new Promise(() => {}),
  })
  assert.equal((await reader.read())[0].pending, true)
  await new Promise((resolve) => setTimeout(resolve, 40))
  const [ended] = await reader.read()
  assert.equal(ended.state, PROVIDER_USAGE_STATES.UNAVAILABLE)
  assert.equal(ended.pending, undefined)
  assert.ok(PROVIDER_USAGE_GRACE_MS < 9000, 'answers before the page stops waiting')
  assert.ok(AGY_USAGE_TIMEOUT_MS > PROVIDER_USAGE_TIMEOUT_MS)
})

test('Hermes 1.x balance runs in the Python that Hermes reports, never its CLI', async () => {
  const command = JSON.stringify(['/opt/py/bin/python3', '-I', '-c', "import sys; sys.path.insert(0, '/opt/hermes'); import runpy; runpy.run_module('hermes_cli.main', run_name='__main__')"])
  const runtime = hermesGatewayPython(`noise\n${command}\n`)
  assert.equal(runtime.python, '/opt/py/bin/python3')
  assert.deepEqual(runtime.args.slice(0, 2), ['-I', '-c'])
  assert.match(runtime.args[2], /^import sys; sys\.path\.insert\(0, '\/opt\/hermes'\); import runpy;\nimport json, re/)
  assert.doesNotMatch(runtime.args[2], /hermes_cli\.main/)
  assert.throws(() => hermesGatewayPython('["python3","-c","print(1)"]'))

  resetHermesRuntimeCache()
  const calls = []
  const reader = createProviderUsageReader({
    enabledRuntimes: ['thinkpool'], providers: () => [],
    exec: async (name, args) => {
      calls.push(name)
      if (args[0] === '--version') return 'Hermes Agent v1.1.2\nInstall directory: /opt/hermes\n'
      if (args[0] === 'config') return 'Config: /home/x/.hermes/profiles/thinkpool/config.yaml\nModel: {"provider": "nous", "model": "x"}\n'
      if (args[0] === '--print-runtime-command') return command
      return '__TP_USAGE__{"ok":true,"logged_in":true,"balances":{"Total usable":3}}'
    },
  })
  const hermes = (await reader.read()).find((entry) => entry.id === 'hermes')
  assert.equal(hermes.balance.amountLeft, 3)
  assert.deepEqual(calls, ['thinkpool', 'thinkpool', 'hermes', '/opt/py/bin/python3'])
  resetHermesRuntimeCache()
})
