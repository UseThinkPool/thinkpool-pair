import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { startCodexSession } from './codex-session.mjs'
import { armInterruptedResume, autoContinueAllowed, dispatchPendingRecap, isMissingResumeError, recoverInterruptedTurn, recoverMissingResumeOnce, sendInterruptedContinue, shouldAttemptNativeResume, supersedeInterruptedResume } from './interrupted-resume.mjs'

const stub = (runtime, result = true) => {
  const sent = []
  return { runtime, sent, session: { sendTurn: (text) => { sent.push(text); return result } } }
}

test('Codex resumes immediately because it has no idle init event', () => {
  const entry = stub('codex')
  assert.equal(armInterruptedResume(entry), 'sent')
  assert.deepEqual(entry.sent, ['continue'])
  assert.equal(entry.pendingAutoResume, false)
})

test('Claude continues at once: a resumed process reports init only after its first message', () => {
  const entry = stub('claude')
  assert.equal(armInterruptedResume(entry), 'sent')
  assert.deepEqual(entry.sent, ['continue'])
  assert.equal(entry.pendingAutoResume, false)
})

test('an ACP runtime waits for its ready event before sending continue', () => {
  const entry = stub('hermes')
  assert.equal(armInterruptedResume(entry), 'armed')
  assert.deepEqual(entry.sent, [])
  assert.equal(entry.pendingAutoResume, true)
  assert.equal(sendInterruptedContinue(entry), true)
  assert.deepEqual(entry.sent, ['continue'])
  assert.equal(entry.pendingAutoResume, false)
})

test('a real human turn cancels a pending auto-resume exactly once', () => {
  const entry = stub('hermes')
  armInterruptedResume(entry)
  assert.equal(supersedeInterruptedResume(entry), true)
  assert.equal(supersedeInterruptedResume(entry), false)
  assert.deepEqual(entry.sent, [])
})

test('a real human turn cancels a restart recovery before its staggered boot', () => {
  const entry = { ...stub('codex'), pendingInterruptedRecovery: { resumable: true, recap: '' } }
  assert.equal(supersedeInterruptedResume(entry), true)
  assert.equal(entry.pendingInterruptedRecovery, null)
  assert.equal(supersedeInterruptedResume(entry), false)
  assert.deepEqual(entry.sent, [])
})

test('a refused or throwing Codex send is reported unavailable, never armed forever', () => {
  assert.equal(armInterruptedResume(stub('codex', false)), 'unavailable')
  const throwing = { runtime: 'codex', session: { sendTurn() { throw new Error('closed') } } }
  assert.equal(armInterruptedResume(throwing), 'unavailable')
  assert.equal(throwing.pendingAutoResume, false)
})

test('stale Codex recovery launches the recap immediately for plain and Flow roles', () => {
  for (const flowRole of [null, 'conductor', 'builder', 'reviewer']) {
    const entry = { ...stub('codex'), flowRole, flushes: 0, flush() { this.flushes++ } }
    assert.equal(recoverInterruptedTurn(entry, { resumable: false, recap: `recap:${flowRole || 'plain'}` }), 'recap-sent')
    assert.deepEqual(entry.sent, [`recap:${flowRole || 'plain'}`])
    assert.equal(entry.pendingRecap, null)
    assert.equal(entry.flushes, 1)
  }
})

test('resumable interrupted Flow roles continue exactly once', () => {
  for (const flowRole of ['conductor', 'builder', 'reviewer']) {
    const entry = { ...stub('codex'), flowRole }
    assert.equal(recoverInterruptedTurn(entry, { resumable: true, recap: 'unused' }), 'sent')
    assert.deepEqual(entry.sent, ['continue'])
    assert.equal(entry.pendingAutoResume, false)
  }
})

test('Claude stale recovery sends its recap at once; an ACP runtime waits', () => {
  const claude = { ...stub('claude'), flush() {} }
  assert.equal(recoverInterruptedTurn(claude, { recap: 'durable recap' }), 'recap-sent')
  assert.deepEqual(claude.sent, ['durable recap'])
  assert.equal(claude.pendingRecap, null)
  const acp = { ...stub('hermes'), flush() {} }
  assert.equal(recoverInterruptedTurn(acp, { recap: 'durable recap' }), 'recap-armed')
  assert.deepEqual(acp.sent, [])
  assert.equal(acp.pendingRecap, 'durable recap')
})

test('a turn that keeps restarting the bridge stops continuing by itself', () => {
  const cut = { kind: 'result', subtype: 'aborted', recovered: true }, work = { kind: 'assistant' }
  const asked = { kind: 'you', cid: 'a' }
  assert.equal(autoContinueAllowed([asked, work]), true)
  assert.equal(autoContinueAllowed([asked, work, cut, work, cut, work]), true)
  assert.equal(autoContinueAllowed([asked, work, cut, work, cut, work, cut, work]), false)
  assert.equal(autoContinueAllowed([asked, cut, cut, cut, { kind: 'you', recovered: true }, work]), false, 'a restored copy is not a new message')
  assert.equal(autoContinueAllowed([asked, cut, cut, cut, { kind: 'you', cid: 'b' }, work]), true)
  assert.equal(autoContinueAllowed([asked, cut, cut, cut, work, { kind: 'result', subtype: 'success' }, work]), true)
})

test('failed recap delivery stays pending for the human turn', () => {
  const entry = { ...stub('codex', false), pendingRecap: 'keep me', flush() {} }
  assert.equal(dispatchPendingRecap(entry), false)
  assert.equal(entry.pendingRecap, 'keep me')
})

test('native missing-thread errors cover Claude and current Codex CLI wording', () => {
  assert.equal(isMissingResumeError('No conversation found for session abc'), true)
  assert.equal(isMissingResumeError('Error: thread/resume: thread/resume failed: no rollout found for thread id abc (code -32600)'), true)
  assert.equal(isMissingResumeError('network timed out'), false)
})

test('a missing Hermes ACP identity is never replaced with a fresh recap session', () => {
  let reopened = false
  const entry = stub('hermes')
  const result = recoverMissingResumeOnce(entry, {
    message: 'No conversation found for session hermes-stale',
    recap: 'must not substitute identity',
    reopen: () => { reopened = true },
  })
  assert.deepEqual(result, { recovered: false, delivery: 'ignored' })
  assert.equal(reopened, false)
  assert.deepEqual(entry.sent, [])
})

test('Hermes always attempts explicit ACP resume instead of silently aging out its identity', () => {
  const oldHermes = { runtime: 'hermes', sessionId: 'hermes-stable', savedAt: 1 }
  assert.equal(shouldAttemptNativeResume(oldHermes, { canResume: () => false }), true)
  assert.equal(shouldAttemptNativeResume({ runtime: 'hermes', sessionId: null }, { canResume: () => true }), false)
  assert.equal(shouldAttemptNativeResume({ runtime: 'claude', sessionId: 'old' }, { canResume: () => false }), false)
  assert.equal(shouldAttemptNativeResume({ runtime: 'codex', sessionId: 'empty' }, { canResume: () => true, codexThreadCanResume: () => false }), false)
})

function fakeCodexChild(onSpawn) {
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.kill = () => child.emit('close', null)
  queueMicrotask(() => onSpawn(child))
  return child
}

test('stale resumed Codex process reopens fresh once, carries Flow role + recap, and never forks a third process', async () => {
  const calls = []
  const role = { flowSessionId: 'flow-1', flowTaskKey: 'review-build', flowRole: 'reviewer', flowReviewTargets: ['build'] }
  let activeEntry = null
  let staleEntry = null

  const spawnImpl = (_cmd, args) => fakeCodexChild((child) => {
    calls.push(args)
    if (calls.length === 1) {
      child.stderr.end('Error: thread/resume failed: no rollout found for thread id stale-thread')
      child.emit('close', 1)
    } else {
      child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'fresh-thread' })}\n`)
      child.stdout.write(`${JSON.stringify({ type: 'turn.completed' })}\n`)
      child.stdout.end()
      child.emit('close', 0)
    }
  })

  const open = ({ resume } = {}) => {
    const entry = { runtime: 'codex', recovered: false, ...role }
    entry.session = startCodexSession({
      cwd: process.cwd(),
      resume,
      spawnImpl,
      appServerGate: () => ({ enabled: false, reason: 'test' }),
      rolePrompt: 'review role',
      onEvent: (evt) => {
        if (evt.kind !== 'error') return
        recoverMissingResumeOnce(entry, {
          message: evt.message,
          recap: 'durable interrupted recap',
          reopen: () => (activeEntry = open()),
        })
      },
    })
    return entry
  }

  staleEntry = activeEntry = open({ resume: 'stale-thread' })
  activeEntry.session.sendTurn('continue')
  await new Promise((resolve) => setTimeout(resolve, 40))

  assert.equal(calls.length, 2, 'one failed resume plus exactly one fresh reopen')
  assert.ok(calls[0].includes('stale-thread'))
  assert.equal(calls[1].includes('resume'), false)
  assert.match(calls[1].at(-1), /durable interrupted recap/)
  assert.deepEqual(
    { flowSessionId: activeEntry.flowSessionId, flowTaskKey: activeEntry.flowTaskKey, flowRole: activeEntry.flowRole, flowReviewTargets: activeEntry.flowReviewTargets },
    role,
  )

  const duplicate = recoverMissingResumeOnce(staleEntry, {
    message: 'no rollout found for thread id stale-thread',
    recap: 'duplicate',
    reopen: () => { throw new Error('must not reopen twice') },
  })
  assert.equal(duplicate.recovered, false)
  assert.equal(calls.length, 2)
  activeEntry.session.end()
})
