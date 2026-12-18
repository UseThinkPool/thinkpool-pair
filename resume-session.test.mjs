import assert from 'node:assert/strict'
import test from 'node:test'
import path from 'node:path'
import os from 'node:os'
import { pickResumeSessionId, transcriptCandidates } from './resume-session.mjs'

const realpath = (p) => p
const cwd = '/Users/max/Projects/thinkpool'
const slug = path.resolve(cwd).replace(/[/\\.:]/g, '-')
const fileFor = (id) => path.join(os.homedir(), '.claude', 'projects', slug, `${id}.jsonl`)

test('a durably persisted id always wins', () => {
  assert.equal(pickResumeSessionId({ persistedSessionId: 'good', sessionId: 'live', cwd, realpath, exists: () => false }), 'good')
})

test('aborted-only lane: the live id resumes when its transcript is on disk (2026-09-30)', () => {
  const seen = []
  const picked = pickResumeSessionId({ persistedSessionId: null, sessionId: '702a2c52', cwd, realpath, exists: (p) => { seen.push(p); return p === fileFor('702a2c52') } })
  assert.equal(picked, '702a2c52')
  assert.deepEqual(seen, [fileFor('702a2c52')])
})

test('a forked id with no transcript is never resumed (2026-07-02 invariant kept)', () => {
  assert.equal(pickResumeSessionId({ persistedSessionId: null, sessionId: '6db6c1e3', cwd, realpath, exists: () => false }), null)
})

test('no ids at all → null; a throwing probe fails closed to null', () => {
  assert.equal(pickResumeSessionId({ persistedSessionId: null, sessionId: null, cwd, realpath }), null)
  assert.equal(pickResumeSessionId({ persistedSessionId: null, sessionId: 'x', cwd, realpath, exists: () => { throw new Error('efs') } }), null)
})

test('a symlinked cwd (/tmp → /private/tmp on macOS) is probed under its realpath slug too', () => {
  const realSlug = path.resolve('/private/tmp').replace(/[/\\.:]/g, '-')
  const realFile = path.join(os.homedir(), '.claude', 'projects', realSlug, 'abc.jsonl')
  const cands = transcriptCandidates('/tmp', 'abc', { realpath: () => '/private/tmp' })
  assert.equal(cands.length, 2)
  assert.equal(cands[1], realFile)
  assert.equal(pickResumeSessionId({ persistedSessionId: null, sessionId: 'abc', cwd: '/tmp', realpath: () => '/private/tmp', exists: (p) => p === realFile }), 'abc')
  assert.equal(pickResumeSessionId({ persistedSessionId: null, sessionId: 'abc', cwd: '/tmp', realpath: () => { throw new Error('ENOENT') }, exists: () => false }), null)
})
