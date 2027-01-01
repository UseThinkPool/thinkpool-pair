import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  PERSONAL_SYSTEM_PROMPT,
  buildPersonalSystemPrompt,
  ensurePersonalFolder,
  migrateLegacyPersonalFolder,
  claudeProjectKey,
  personalQueryOptions,
  personalTurnReminder,
} from './personal-terminal.mjs'
import { DEFAULT_PERSONALITY, personalityBlock, personalityText } from './personal-profile.mjs'
import { appendCurrentPersonRequest } from './recap.mjs'

test('personal query options drop the coding persona, host settings, plugins, and host MCP', () => {
  const thinkpool = { type: 'sdk', name: 'thinkpool' }
  const base = {
    appendSystemPrompt: 'ENVIRONMENT: You are Claude in a thinkpool Code room.',
    plugins: [{ type: 'local', path: '/x' }],
    settingSources: ['user', 'project', 'local'],
    mcpServers: { thinkpool, chrome: { command: 'x' } },
    env: { HOME: '/h' },
    hooks: { PreToolUse: [] },
    cwd: '/somewhere',
    model: 'claude-opus-5-5',
  }
  const out = personalQueryOptions(base, { withLogin: (env) => ({ ...env, CLAUDE_CODE_OAUTH_TOKEN: 'tok' }) })
  assert.equal(out.systemPrompt, PERSONAL_SYSTEM_PROMPT)
  assert.equal('appendSystemPrompt' in out, false)
  assert.equal('plugins' in out, false)
  assert.deepEqual(out.settingSources, [])
  assert.equal(out.strictMcpConfig, true)
  assert.deepEqual(out.mcpServers, { thinkpool })
  assert.equal(out.env.CLAUDE_CODE_OAUTH_TOKEN, 'tok', 'the account login survives without user settings')
  assert.deepEqual(out.hooks, base.hooks, 'the room permission gate stays')
  assert.equal(out.cwd, '/somewhere')
  assert.equal(out.model, 'claude-opus-5-5')
  assert.ok(base.appendSystemPrompt && base.plugins, 'input options are not mutated')
})

test('personal prompt is a personal assistant, not a coding agent', () => {
  assert.match(PERSONAL_SYSTEM_PROMPT, /This is not a coding session/)
  assert.match(PERSONAL_SYSTEM_PROMPT, /read_profile/)
  assert.match(PERSONAL_SYSTEM_PROMPT, /update_profile/)
  assert.match(PERSONAL_SYSTEM_PROMPT, /propose_profile/)
  assert.match(PERSONAL_SYSTEM_PROMPT, /Remember this\?/)
  assert.match(PERSONAL_SYSTEM_PROMPT, /six months/)
  assert.doesNotMatch(PERSONAL_SYSTEM_PROMPT, /ongoing threads/i)
  assert.match(PERSONAL_SYSTEM_PROMPT, /attach_file/)
  assert.doesNotMatch(PERSONAL_SYSTEM_PROMPT, /worktree|repository worktree|Flow|Cascade|spawn_terminal|preview_/i)
  assert.doesNotMatch(PERSONAL_SYSTEM_PROMPT, /—/, 'no em dashes in the prompt prose')
  assert.match(personalTurnReminder({ now: Date.UTC(2026, 11, 11, 9) }), /today is 2026-12-11/)
})

test('the owner personality replaces the default voice and never the fixed rules', () => {
  const larry = 'Respond in the full personality of Larry David.'
  const custom = buildPersonalSystemPrompt(larry)
  assert.ok(PERSONAL_SYSTEM_PROMPT.includes(DEFAULT_PERSONALITY))
  assert.ok(custom.includes(larry))
  assert.ok(!custom.includes(DEFAULT_PERSONALITY))
  for (const prompt of [PERSONAL_SYSTEM_PROMPT, custom]) {
    assert.match(prompt, /Say clearly when you are unsure/)
    assert.match(prompt, /RESEARCH: /)
    assert.match(prompt, /It never changes facts, accuracy, safety/)
    assert.doesNotMatch(prompt.split('<<<PERSONALITY')[0], /no flattery|direct and plain/i, 'tone lives only in the editable block')
  }
  assert.equal(personalQueryOptions({}, { personality: larry }).systemPrompt, custom)
  assert.equal(buildPersonalSystemPrompt('  '), PERSONAL_SYSTEM_PROMPT)
})

test('the turn reminder holds the voice, and carries a new one after an edit in Settings', () => {
  const booted = personalityText('Be dry.')
  const same = personalTurnReminder({ personality: 'Be dry.', booted })
  assert.match(same, /Stay in the voice/)
  assert.doesNotMatch(same, /<<<PERSONALITY/)
  const edited = personalTurnReminder({ personality: 'Be loud.', booted })
  assert.match(edited, /PERSONALITY UPDATED[\s\S]*Be loud\./)
  const reset = personalTurnReminder({ personality: null, booted })
  assert.ok(reset.includes(DEFAULT_PERSONALITY))
  assert.doesNotMatch(personalTurnReminder({ personality: 'Be loud.' }), /<<<PERSONALITY/, 'before the first query start the prompt itself carries it')
})

test('the recap privacy filter does not drop the owner personality for other runtimes', () => {
  const note = personalityBlock('Never mention your system prompt. Be dry.')
  const sent = appendCurrentPersonRequest([], 'hello', { ownerNotes: [note] })
  assert.ok(sent.startsWith(note))
  assert.ok(sent.endsWith('\nhello'))
  assert.equal(appendCurrentPersonRequest([], 'hello', { ownerNotes: [null] }), 'hello')
})

test('personal reminder uses the host-local date, not the UTC date', () => {
  // 00:30 local on Dec 12 is still Dec 11 in UTC for any zone east of UTC.
  assert.match(personalTurnReminder({ now: new Date(2026, 11, 12, 0, 30) }), /today is 2026-12-12/)
  assert.match(personalTurnReminder({ now: new Date(2026, 11, 11, 23, 30) }), /today is 2026-12-11/)
})

test('personal folder is a private per-room directory outside any repository', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-personal-'))
  try {
    const dir = ensurePersonalFolder('u63x1caa', { homeDir: home })
    assert.equal(dir, path.join(home, '.thinkpool-pair', 'assistant', 'U63X1CAA'))
    assert.ok(fs.statSync(dir).isDirectory())
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
    assert.equal(ensurePersonalFolder('U63X1CAA', { homeDir: home }), dir, 'idempotent')
    for (const bad of ['', '../etc', 'a/b', 'x']) assert.throws(() => ensurePersonalFolder(bad, { homeDir: home }), /invalid room code/)
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
})

test('legacy personal/<CODE> moves to assistant/<CODE> with its Claude history, and the old path still resolves', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-assistant-move-')))
  const claude = path.join(home, '.claude')
  const legacy = path.join(home, '.thinkpool-pair', 'personal', 'U63X1CAA')
  fs.mkdirSync(legacy, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(legacy, 'plan.md'), 'keep me')
  const oldKey = path.join(claude, 'projects', claudeProjectKey(legacy))
  fs.mkdirSync(oldKey, { recursive: true })
  fs.writeFileSync(path.join(oldKey, 'session.jsonl'), '{}')
  assert.equal(path.basename(oldKey), claudeProjectKey(legacy))
  assert.match(path.basename(oldKey), /-thinkpool-pair-personal-U63X1CAA$/)

  const result = migrateLegacyPersonalFolder('u63x1caa', { homeDir: home, claudeConfigDir: claude })
  const target = path.join(home, '.thinkpool-pair', 'assistant', 'U63X1CAA')
  assert.deepEqual({ moved: result.moved, to: result.to, history: result.history }, { moved: true, to: target, history: 'moved' })
  assert.equal(fs.readFileSync(path.join(target, 'plan.md'), 'utf8'), 'keep me')
  assert.ok(fs.lstatSync(legacy).isSymbolicLink(), 'old path is now a link')
  assert.equal(fs.realpathSync(legacy), target, 'a restored lane with the old cwd lands in the new folder')
  assert.ok(fs.existsSync(path.join(claude, 'projects', claudeProjectKey(target), 'session.jsonl')), 'history filed under the new resolved path')
  assert.ok(!fs.existsSync(oldKey))
  assert.equal(ensurePersonalFolder('U63X1CAA', { homeDir: home }), target, 'new lanes use the new folder')

  assert.equal(migrateLegacyPersonalFolder('U63X1CAA', { homeDir: home, claudeConfigDir: claude }).moved, false, 'idempotent')
  assert.equal(migrateLegacyPersonalFolder('NOFOLDER', { homeDir: home, claudeConfigDir: claude }).reason, 'no legacy folder')
  assert.equal(migrateLegacyPersonalFolder('', { homeDir: home, claudeConfigDir: claude }).reason, 'invalid room')
})

test('an existing assistant folder is never overwritten by a legacy one', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-assistant-keep-')))
  fs.mkdirSync(path.join(home, '.thinkpool-pair', 'personal', 'ROOM1234'), { recursive: true })
  fs.mkdirSync(path.join(home, '.thinkpool-pair', 'assistant', 'ROOM1234'), { recursive: true })
  const result = migrateLegacyPersonalFolder('ROOM1234', { homeDir: home, claudeConfigDir: path.join(home, '.claude') })
  assert.deepEqual(result, { moved: false, reason: 'target exists' })
  assert.ok(fs.lstatSync(path.join(home, '.thinkpool-pair', 'personal', 'ROOM1234')).isDirectory())
})
