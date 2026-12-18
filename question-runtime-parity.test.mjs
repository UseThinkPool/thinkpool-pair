import test from 'node:test'
import assert from 'node:assert/strict'
import { askUserQuestionHookOutput } from './claude-session.mjs'
import { codexUserInputResponse } from './codex-session.mjs'
import { hermesUserInputResponse } from './question-response.mjs'

const questions = [{ id: 'policy', header: 'Policy', question: 'Which policy?', options: [] }]
const answer = {
  decision: 'answer:Policy: Exact Claude parity',
  answers: { policy: { answers: ['Exact Claude parity', 'and preserve custom text'] }, forged: { answers: ['drop me'] } },
  responder: { id: '11111111-1111-4111-8111-111111111111', name: 'Maks' },
}

test('Claude, Codex, and Hermes all receive a submitted thinkpool MCQ answer', () => {
  const claude = askUserQuestionHookOutput(answer)
  assert.match(claude.hookSpecificOutput.permissionDecisionReason, /Exact Claude parity/)
  assert.match(claude.hookSpecificOutput.permissionDecisionReason, /Maks answered/)
  assert.deepEqual(codexUserInputResponse(answer, questions), {
    answers: { policy: { answers: ['Exact Claude parity', 'and preserve custom text'] } },
    responder: answer.responder,
  })
  assert.deepEqual(hermesUserInputResponse(answer, questions), {
    status: 'answered',
    answers: { policy: { answers: ['Exact Claude parity', 'and preserve custom text'] } },
    responder: answer.responder,
  })
})

test('all three runtimes treat a dismissal as no selected answer', () => {
  assert.match(askUserQuestionHookOutput('dismiss').hookSpecificOutput.permissionDecisionReason, /dismissed/i)
  assert.deepEqual(codexUserInputResponse('dismiss', questions), { answers: {} })
  assert.deepEqual(hermesUserInputResponse('dismiss', questions), { status: 'dismissed', answers: {} })
})
