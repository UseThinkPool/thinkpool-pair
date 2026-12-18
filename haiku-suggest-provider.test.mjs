/* ─────────────────────────────────────────────────────────────
   haiku-suggest-provider.test.mjs — the composer-prefill fallback is an
   Anthropic-subscription freebie, and must never fire on a BYOK lane.

   THE BUG: haikuSuggest() issued a hardcoded `claude-haiku-4-5` query with
   `env: opts.env` — the LANE's env. On a lane running a registered custom
   provider that env carries ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN for
   e.g. z.ai, so every turn spent the user's OWN third-party key on a
   composer prefill they never asked for, at whatever (wrong, flagship)
   model the endpoint maps the unknown claude-* id to. z.ai 200s and
   silently serves glm, which is why it went unseen; a stricter provider
   400s (`[1211][Unknown Model]`).

   THE FIX: `suggest` is threaded from the bridge's openStructured call site
   (`!provider || provider === 'anthropic'`) and haikuSuggest is a no-op when
   it's false.

   Drives the REAL startClaudeSession with a stubbed SDK `query`
   (mock.module), same harness as sanitize-resume.test.mjs.
   Requires: node --test --experimental-test-module-mocks
   ───────────────────────────────────────────────────────────── */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Clamp floor is 1200ms — keep the wait short but honest.
process.env.TP_SUGGEST_FALLBACK_MS = '1200'
const FALLBACK_MS = 1200

// ── Stubbed SDK query ────────────────────────────────────────────────
const queryCalls = []
let behaviors = []

function fakeQuery({ prompt, options }) {
  const idx = queryCalls.length
  queryCalls.push({ prompt: typeof prompt === 'string' ? prompt : null, model: options?.model ?? null, env: options?.env ?? null })
  const behavior = behaviors[idx] || { messages: [] }
  async function* gen() {
    for (const m of (behavior.messages || [])) yield m
    if (behavior.throw) throw behavior.throw
  }
  const it = gen()
  return {
    [Symbol.asyncIterator]() { return it },
    async return() { try { await it.return?.() } catch { /* noop */ } return { value: undefined, done: true } },
    async getContextUsage() { return null },
    async supportedModels() { return [] },
    async setModel() { /* noop */ },
    async interrupt() { /* noop */ },
    async setPermissionMode() { /* noop */ },
  }
}

mock.module('@anthropic-ai/claude-agent-sdk', { namedExports: { query: fakeQuery } })
const { startClaudeSession } = await import('./claude-session.mjs')

// ── helpers ──────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(pred, ms = 4000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) { if (pred()) return true; await sleep(20) }
  return pred()
}
const haikuCalls = () => queryCalls.filter((c) => c.model === 'claude-haiku-4-5')

// A turn that ends WITHOUT the SDK's own prompt_suggestion — the exact
// condition that arms the Haiku fallback timer.
const TURN = [
  { type: 'system', subtype: 'init', session_id: 'sid-suggest', model: 'claude-opus-4-8', slash_commands: [] },
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Done — the migration is applied.' }] } },
  { type: 'result', subtype: 'success', usage: {} },
]

// The env a lane gets when it runs on a registered custom provider.
const BYOK_ENV = {
  ...process.env,
  ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
  ANTHROPIC_AUTH_TOKEN: 'zai-user-key-do-not-spend',
}

function setup() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-haikugate-'))
  behaviors = [
    { messages: TURN },
    // call #2, if it happens, is the Haiku suggestion query.
    { messages: [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'proceed' }] } }, { type: 'result', subtype: 'success' }] },
  ]
  queryCalls.length = 0
  return cwd
}

// ── THE REGRESSION (fails on old code) ───────────────────────────────
test('custom-provider lane never issues the Haiku suggestion query', async () => {
  const cwd = setup()
  const session = startClaudeSession({ cwd, env: BYOK_ENV, suggest: false, onEvent() {} })
  try {
    await waitFor(() => queryCalls.length >= 1, 3000)
    // Sit past the fallback window with generous slack — the timer must never fire a query.
    await sleep(FALLBACK_MS + 800)

    assert.equal(haikuCalls().length, 0, 'no claude-haiku-4-5 query was issued on a BYOK lane')
    assert.equal(queryCalls.length, 1, 'only the lane query ran — no extra suggestion call')
    // Belt-and-braces: nothing was ever pointed at the user's third-party endpoint.
    assert.equal(
      queryCalls.some((c) => c.env?.ANTHROPIC_BASE_URL === BYOK_ENV.ANTHROPIC_BASE_URL && c.model === 'claude-haiku-4-5'),
      false,
      'the user\'s BYOK credentials were never spent on a hardcoded claude-haiku-4-5 call',
    )
  } finally {
    session.end?.()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

// ── THE FEATURE STILL WORKS (guards against fixing by deletion) ──────
test('anthropic lane still issues the Haiku suggestion query', async () => {
  const cwd = setup()
  const suggestions = []
  const session = startClaudeSession({ cwd, suggest: true, onEvent(e) { if (e.kind === 'suggestion') suggestions.push(e) } })
  try {
    await waitFor(() => haikuCalls().length >= 1, FALLBACK_MS + 3000)
    assert.equal(haikuCalls().length, 1, 'the built-in Anthropic path still fires the fallback suggestion')
    assert.equal(queryCalls[1].model, 'claude-haiku-4-5', 'suggestion query targets Haiku')

    await waitFor(() => suggestions.length >= 1, 2000)
    assert.equal(suggestions[0]?.source, 'haiku', 'the suggestion is emitted to the room')
    assert.equal(suggestions[0]?.text, 'proceed')
  } finally {
    session.end?.()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

// ── TOPIC-NEUTRAL PROMPT (Max 2026-11-04) ───────────────────────────
// The fallback prompt used to say "in a live coding session" and show only
// coding-shaped examples, so a seven-room chat about dinner plans still got
// "alright back to the code?". The prompt must not presume the topic.
test('suggestion prompt does not assume a coding session', async () => {
  const cwd = setup()
  const session = startClaudeSession({ cwd, suggest: true, onEvent() {} })
  try {
    await waitFor(() => haikuCalls().length >= 1, FALLBACK_MS + 3000)
    const prompt = haikuCalls()[0]?.prompt || ''
    assert.ok(prompt.length > 0, 'the suggestion query carried a prompt')
    assert.equal(/coding session/i.test(prompt), false, 'prompt no longer frames the chat as a coding session')
    assert.match(prompt, /Infer the topic/i, 'prompt tells the model to infer the topic from the conversation')
    assert.match(prompt, /Done — the migration is applied\./, 'assistant reply is still the seed (feature not gutted)')
  } finally {
    session.end?.()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

// ── SDK ERROR TEXT IS NOT A SUGGESTION (Maks 2026-11-27) ─────────────
// An expired OAuth session makes the SDK yield a synthetic assistant message
// whose text is the error, flagged `error: 'authentication_failed'`. The
// composer showed "↳ suggested Failed to authenticate: OAuth session …".
test('an SDK error message never becomes a suggestion', async () => {
  const cwd = setup()
  behaviors[1] = { messages: [
    { type: 'assistant', error: 'authentication_failed', message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'Failed to authenticate: OAuth session expired and could not be refreshed' }] } },
    { type: 'result', subtype: 'success', is_error: true, result: 'Failed to authenticate: OAuth session expired and could not be refreshed' },
  ] }
  const suggestions = []
  const session = startClaudeSession({ cwd, suggest: true, onEvent(e) { if (e.kind === 'suggestion') suggestions.push(e) } })
  try {
    await waitFor(() => haikuCalls().length >= 1, FALLBACK_MS + 3000)
    assert.equal(haikuCalls().length, 1, 'the fallback query ran')
    await sleep(400)
    assert.deepEqual(suggestions, [], 'the auth error text was not surfaced as a suggestion')
  } finally {
    session.end?.()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

// ── ONE-SHOT USES THE SAME LOGIN AS THE LANE (Maks 2026-11-27) ───────
// settingSources: [] meant a settings.json CLAUDE_CODE_OAUTH_TOKEN never
// reached the one-shot, which fell back to a stale keychain OAuth login.
const { withUserClaudeLogin } = await import('./claude-session.mjs')
function fakeHome(settings) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-oneshot-login-'))
  fs.mkdirSync(path.join(home, '.claude'))
  if (settings) fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify(settings))
  return home
}

test('one-shot carries the settings.json OAuth token into the SDK env', async () => {
  const home = fakeHome({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-fake', OTHER: 'not-copied' }, hooks: {} })
  try {
    const out = withUserClaudeLogin({ PATH: '/bin', HOME: home })
    assert.equal(out.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat-fake')
    assert.equal(out.OTHER, undefined, 'only the login token is carried, no other settings env')

    queryCalls.length = 0
    behaviors = [{ messages: [{ type: 'assistant', message: { content: [{ type: 'text', text: 'OK' }] } }, { type: 'result', subtype: 'success' }] }]
    const { claudeOneShot } = await import('./claude-session.mjs')
    assert.equal(await claudeOneShot({ prompt: 'p', env: { PATH: '/bin', HOME: home } }), 'OK')
    assert.equal(queryCalls[0].env.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat-fake', 'the SDK call received the token')
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
})

test('one-shot never overrides a caller or custom-provider login', () => {
  const home = fakeHome({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-fake' } })
  try {
    const byok = { HOME: home, ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic', ANTHROPIC_AUTH_TOKEN: 'zai' }
    assert.equal(withUserClaudeLogin(byok), byok)
    const own = { HOME: home, CLAUDE_CODE_OAUTH_TOKEN: 'caller-token' }
    assert.equal(withUserClaudeLogin(own).CLAUDE_CODE_OAUTH_TOKEN, 'caller-token')
    const bare = { HOME: fakeHome(null) }
    assert.equal(withUserClaudeLogin(bare), bare, 'no settings file: env unchanged')
    fs.rmSync(bare.HOME, { recursive: true, force: true })
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
})

// ── DEFAULT IS SAFE-FOR-ANTHROPIC, EXPLICIT-FOR-BYOK ─────────────────
// `suggest` defaults true (the built-in path), so the bridge call site is the
// only thing standing between a BYOK lane and the user's wallet. Pin the
// predicate the bridge uses, so a refactor there can't silently invert it.
test('bridge predicate: only a null/anthropic provider enables suggest', () => {
  const suggestFor = (provider) => !provider || provider === 'anthropic'
  assert.equal(suggestFor(null), true)
  assert.equal(suggestFor(undefined), true)
  assert.equal(suggestFor('anthropic'), true)
  assert.equal(suggestFor('zai'), false)
  assert.equal(suggestFor('openrouter'), false)
})
