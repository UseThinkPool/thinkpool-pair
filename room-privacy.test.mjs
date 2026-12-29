// One room, partner or project must not reach another's (audit 2026-12-29).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { autoAllow, isSafeDocWrite } from './claude-session.mjs'
import * as store from './session-store.mjs'

const temp = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-privacy-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('a terminal id cannot reach another room on the same computer', async (t) => {
  const previous = process.env.TP_PAIR_ROOT
  process.env.TP_PAIR_ROOT = temp(t)
  t.after(() => { if (previous === undefined) delete process.env.TP_PAIR_ROOT; else process.env.TP_PAIR_ROOT = previous })
  const line = { kind: 'assistant', cid: 'c1', blocks: [{ type: 'text', text: 'private line' }], seq: 1, ts: 1 }
  store.appendDurableEvents('ROOMB', 't1', [line])
  store.appendDurableEvents('ROOMA', 'own', [line])
  assert.equal(store.readDurablePage('ROOMB', 't1', null).events.length, 1)
  assert.equal(store.readDurablePage('ROOMA', 'own', null).events.length, 1)

  for (const id of ['../ROOMB/t1', '..\\ROOMB\\t1', './../ROOMB/t1', '/etc/x', '..', '.', '', null, 7, {}, ['t1']]) {
    assert.equal(store.safeTerminalId(id), false, String(id))
    assert.equal(store.hasDurableArchive('ROOMA', id), false, String(id))
    assert.deepEqual(store.readDurablePage('ROOMA', id, null).events, [], String(id))
  }
  const search = await store.searchDurableSessionEventsAsync('ROOMA', [{ term: '../ROOMB/t1' }, { term: 'own' }], 'private')
  assert.deepEqual(search.results.map((r) => r.term), ['own'], 'search skips the bad id and still answers for the good one')

  store.flushSession('ROOMB', 't1', { log: [line], keep: true })
  const file = path.join(process.env.TP_PAIR_ROOT, 'ROOMB', 't1.json')
  const before = fs.readFileSync(file, 'utf8')
  assert.equal(store.flushSession('ROOMA', '../ROOMB/t1', { log: [] }), false)
  store.appendDurableEvents('ROOMA', '../ROOMB/t1', [{ ...line, seq: 2 }])
  assert.equal(store.deleteSession('ROOMA', '../ROOMB/t1'), false)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
  assert.equal(store.readDurablePage('ROOMB', 't1', null).events.length, 1)
})

test('CLAUDE.md and session notes skip the card only inside the terminal\'s project', (t) => {
  const base = temp(t)
  const project = path.join(base, 'project')
  const other = path.join(base, 'other')
  for (const dir of [path.join(project, 'src'), other]) fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(other, 'CLAUDE.md'), 'other project')
  fs.symlinkSync(other, path.join(project, 'linked'))
  fs.symlinkSync(path.join(other, 'CLAUDE.md'), path.join(project, 'src', 'CLAUDE.md'))
  fs.symlinkSync(path.join(other, 'missing'), path.join(project, 'dangling'))
  const auto = (file_path, cwd = project) => autoAllow({ toolName: 'Write', input: { file_path }, cwd })

  for (const file of ['CLAUDE.md', path.join(project, 'CLAUDE.md'), 'docs/new/CLAUDE.md', '.claude/SESSIONS/wizard/x.md']) assert.equal(auto(file), true, file)
  for (const file of [
    path.join(other, 'CLAUDE.md'), '../other/CLAUDE.md', path.join(os.homedir(), '.claude', 'CLAUDE.md'),
    'linked/CLAUDE.md', 'src/CLAUDE.md', 'dangling/CLAUDE.md', '.claude/SESSIONS/../../src/app.js', `${project}-old/CLAUDE.md`,
  ]) assert.equal(auto(file), false, file)
  assert.equal(auto(path.join(os.homedir(), '.claude', 'CLAUDE.md'), os.homedir()), false, 'the home folder is not a project')
  assert.equal(auto(path.join(base, 'CLAUDE.md'), '/'), false)
  assert.equal(isSafeDocWrite('Write', { file_path: 'CLAUDE.md' }), false, 'an unknown folder asks')
})
