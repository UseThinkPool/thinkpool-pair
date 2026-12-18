import test from 'node:test'
import assert from 'node:assert/strict'
import {
  spawnedLaneDecision,
  isQuestionRequest,
  isCrossPostTool,
  WORKER_QUESTION_REASON,
  WORKER_CROSSPOST_REASON,
} from './spawned-lane-policy.mjs'

// A question request denies with the exact worker reason.
test('question request denies with the worker reason', () => {
  const d = spawnedLaneDecision({ req: { toolName: 'AskUserQuestion', risk: 'ask', questions: [{ question: 'x' }] }, sliceType: null })
  assert.equal(d.decision, 'deny')
  assert.equal(d.reason, WORKER_QUESTION_REASON)
  assert.match(d.reason, /worker lane: you cannot ask the room/)
  // The other question shapes are equivalent denials.
  assert.equal(spawnedLaneDecision({ req: { risk: 'ask' } }).decision, 'deny')
  assert.equal(spawnedLaneDecision({ req: { questions: [{ question: 'y' }] } }).decision, 'deny')
  // Even for a review lane, the question branch wins (never asks).
  assert.equal(spawnedLaneDecision({ req: { toolName: 'AskUserQuestion', risk: 'ask' }, sliceType: 'review' }).decision, 'deny')
})

// A review-slice Write denies (deny-by-default allowlist).
test('review-slice Write denies', () => {
  const d = spawnedLaneDecision({ req: { toolName: 'Write', input: { file_path: '/tmp/x', content: 'x' } }, sliceType: 'review' })
  assert.equal(d.decision, 'deny')
  assert.match(d.reason, /read-only review lane/i)
})

// A review-slice Read allows.
test('review-slice Read allows', () => {
  const d = spawnedLaneDecision({ req: { toolName: 'Read', input: { file_path: '/tmp/x' } }, sliceType: 'review' })
  assert.equal(d.decision, 'allow')
})

// A review-slice unknown/mcp title still denies (deny-by-default).
test('review-slice unknown or ACP-title tool denies', () => {
  assert.equal(spawnedLaneDecision({ req: { toolName: 'post_to_terminal', input: {} }, sliceType: 'review' }).decision, 'deny')
  assert.equal(spawnedLaneDecision({ req: { toolName: 'mcp__thinkpool__frobnicate', input: {} }, sliceType: 'review' }).decision, 'deny')
})

// A worker Bash allows (worker autonomy).
test('worker Bash allows', () => {
  const d = spawnedLaneDecision({ req: { toolName: 'Bash', input: { command: 'ls' }, risk: 'medium' }, sliceType: null })
  assert.equal(d.decision, 'allow')
})

// A worker AskUserQuestion denies (a worker never asks).
test('worker AskUserQuestion denies', () => {
  const d = spawnedLaneDecision({ req: { toolName: 'AskUserQuestion', risk: 'ask', questions: [{ question: 'z' }] }, sliceType: 'feature' })
  assert.equal(d.decision, 'deny')
  assert.equal(d.reason, WORKER_QUESTION_REASON)
})

// A spawned cross-post denies with the cross-post reason, on the bare and
// namespaced names.
test('spawned cross-post denies with the cross-post reason', () => {
  for (const toolName of ['post_to_terminal', 'post_to_session', 'mcp__thinkpool__post_to_terminal', 'mcp__thinkpool__post_to_session']) {
    const d = spawnedLaneDecision({ req: { toolName, risk: 'high' } })
    assert.equal(d.decision, 'deny', `${toolName} must deny`)
    assert.equal(d.reason, WORKER_CROSSPOST_REASON)
  }
})

// Helpers.
test('isQuestionRequest and isCrossPostTool classify correctly', () => {
  assert.equal(isQuestionRequest({ toolName: 'AskUserQuestion' }), true)
  assert.equal(isQuestionRequest({ risk: 'ask' }), true)
  assert.equal(isQuestionRequest({ questions: [{}] }), true)
  assert.equal(isQuestionRequest({ toolName: 'Bash' }), false)
  assert.equal(isQuestionRequest({ questions: [] }), false)
  assert.equal(isCrossPostTool('post_to_terminal'), true)
  assert.equal(isCrossPostTool('mcp__thinkpool__post_to_session'), true)
  assert.equal(isCrossPostTool('post_to_sessions'), false)
  assert.equal(isCrossPostTool('read_terminal'), false)
})

// Defensive: missing req is a no-op allow (worker).
test('missing request allows (worker default)', () => {
  assert.equal(spawnedLaneDecision({}).decision, 'allow')
  assert.equal(spawnedLaneDecision({ req: {} }).decision, 'allow')
})
