import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildLaneWorkSnapshot,
  normalizeLaneWorkSnapshot,
  readLaneWorkGit,
} from './lane-work-snapshot.mjs'

const sha = 'a'.repeat(40)
const entry = {
  id: 'terminal-1',
  runtime: 'codex',
  model: 'gpt-5.6-terra',
  mode: 'default',
  _turnRev: 7,
  cwd: '/private/host/worktree',
  spawnedBy: 'terminal-parent',
}

test('builds a bounded worker snapshot without host or transcript data', () => {
  const snapshot = buildLaneWorkSnapshot(entry, {
    now: Date.parse('2026-07-30T12:00:00.000Z'),
    gitFacts: { headSha: sha, worktreeState: 'dirty', changed: ['secret.js'] },
  })
  assert.deepEqual(snapshot, {
    version: 2,
    terminalId: 'terminal-1',
    turnRev: 7,
    capturedAt: '2026-07-30T12:00:00.000Z',
    identity: {
      runtime: 'codex',
      laneRole: 'worker',
      model: 'gpt-5.6-terra',
      mode: 'default',
      parentTerminalId: 'terminal-parent',
    },
    git: { worktreeState: 'dirty', headSha: sha },
  })
  const serialized = JSON.stringify(snapshot)
  assert.equal(serialized.includes('/private/'), false)
  assert.equal(serialized.includes('secret.js'), false)
})

test('maps flow and side roles without treating flow dispatch refs as terminal parents', () => {
  const flow = buildLaneWorkSnapshot({
    ...entry,
    spawnedBy: 'flow:run-1',
    flowSessionId: 'flow-1',
    flowTaskKey: 'task-1',
    flowRole: 'reviewer',
  }, { gitFacts: { worktreeState: 'clean', headSha: sha } })
  assert.equal(flow.identity.laneRole, 'flow-reviewer')
  assert.equal(flow.identity.parentTerminalId, undefined)
  assert.equal(flow.identity.flowId, 'flow-1')
  const side = buildLaneWorkSnapshot({
    ...entry,
    spawnedBy: null,
    sideParent: 'terminal-parent',
  }, { gitFacts: { worktreeState: 'clean' } })
  assert.equal(side.identity.laneRole, 'side')
})

test('git collection reduces porcelain output to clean, dirty, or unavailable', () => {
  const calls = []
  const dirty = readLaneWorkGit('/host/worktree', (_cmd, args) => {
    calls.push(args)
    return args.includes('rev-parse') ? `${sha}\n` : ' M private-file.js\n'
  })
  assert.deepEqual(dirty, { headSha: sha, worktreeState: 'dirty' })
  assert.equal(JSON.stringify(dirty).includes('private-file.js'), false)
  assert.equal(calls.length, 2)
  assert.deepEqual(readLaneWorkGit('/host/worktree', () => { throw new Error('offline') }), { worktreeState: 'unavailable' })
})

test('counts changed paths only from a clean captured turn baseline', () => {
  const calls = []
  const facts = readLaneWorkGit('/host/worktree', (_cmd, args) => {
    calls.push(args)
    if (args.includes('rev-parse')) return `${sha}\n`
    if (args.includes('status')) return ' M source.js\n'
    if (args.includes('diff')) return 'source.js\0shared.js\0'
    if (args.includes('ls-files')) return 'new.js\0source.js\0'
    return ''
  }, { headSha: sha, worktreeState: 'clean' })
  assert.deepEqual(facts, { headSha: sha, worktreeState: 'dirty', headChanged: false, changedFileCount: 3 })
  assert.equal(JSON.stringify(facts).includes('source.js'), false)
  assert.equal(calls.length, 4)

  const dirtyBaseline = readLaneWorkGit('/host/worktree', (_cmd, args) => {
    if (args.includes('rev-parse')) return `${sha}\n`
    if (args.includes('status')) return ' M source.js\n'
    throw new Error('diff must not run')
  }, { headSha: sha, worktreeState: 'dirty' })
  assert.deepEqual(dirtyBaseline, { headSha: sha, worktreeState: 'dirty' })
})

test('records whether the turn created a new commit without exposing the baseline SHA', () => {
  const nextSha = 'b'.repeat(40)
  const facts = readLaneWorkGit('/host/worktree', (_cmd, args) => {
    if (args.includes('rev-parse')) return `${nextSha}\n`
    if (args.includes('log')) return 'Refresh structured dispatch contracts\n'
    if (args.includes('status')) return ''
    if (args.includes('diff')) return 'source.js\0'
    if (args.includes('ls-files')) return ''
    return ''
  }, { headSha: sha, worktreeState: 'clean' })

  assert.deepEqual(facts, {
    headSha: nextSha,
    headSubject: 'Refresh structured dispatch contracts',
    worktreeState: 'clean',
    headChanged: true,
    changedFileCount: 1,
  })
  assert.equal(JSON.stringify(facts).includes(sha), false)
})

test('invalid or privacy-shaped fields fail closed', () => {
  const valid = buildLaneWorkSnapshot(entry, { gitFacts: { worktreeState: 'clean', headSha: sha } })
  assert.equal(normalizeLaneWorkSnapshot({ ...valid, terminalId: '/Users/max/private' }), null)
  assert.equal(normalizeLaneWorkSnapshot({ ...valid, turnRev: 0 }), null)
  assert.equal(normalizeLaneWorkSnapshot({ ...valid, identity: { ...valid.identity, runtime: 'unknown' } }), null)
  const sanitized = normalizeLaneWorkSnapshot({ ...valid, identity: { ...valid.identity, model: 'api_key=secret' } })
  assert.equal(sanitized.identity.model, undefined)
  const privateSubject = normalizeLaneWorkSnapshot({
    ...valid,
    git: { ...valid.git, headChanged: true, headSubject: 'api_key=secret' },
  })
  assert.equal(privateSubject.git.headSubject, undefined)
})
