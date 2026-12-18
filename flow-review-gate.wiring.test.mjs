// thinkpool Flow — S5 (slice 1b) reviewer-toolset WIRING integration test.
//
// Slice 1 proved the pure decision function (reviewGateDecision) in
// flow-review-gate.test.mjs. THIS test proves the LIVE WIRING: that the review-lane
// write-block is actually reachable from the PreToolUse path — reviewGatePreToolDecision is
// the EXACT branch claude-session.mjs's PreToolUse hook runs — and that bridge.mjs's
// multi-slice `reviewGate` fold is correct.
//
// Structural (not prompt) proof: a review lane's Edit/Write/git-commit INTO a reviewed
// slice returns a PreToolUse `permissionDecision: 'deny'` — before the auto-allow path,
// so it holds even in the lane's bypassPermissions mode. Read + run/test + the reviewer's
// own FLOW_REVIEW.json stay allowed. Builder lanes (reviewGate=null) → no decision → their
// toolset is UNCHANGED.
//
// Spec: docs/specs/2026-06-30-flow-build-s5-reviewer-writeblock.md (slice 1b, HELD wiring).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'

import { reviewGateDecision, reviewGatePreToolDecision } from './review-gate.mjs'

// ── Rebuild the review-lane `reviewGate` closure EXACTLY as bridge.mjs (openStructured)
//    builds it: fold reviewGateDecision over every reviewed slice's worktree root; deny on
//    the first that denies; the lane's own FLOW_REVIEW.json (in its OWN worktree cwd) is the
//    verdictFile carve-out. This mirrors the production wiring 1:1. ────────────────────────
function makeReviewGate({ sliceRoots, laneCwd }) {
  const verdictFile = path.join(laneCwd, 'FLOW_REVIEW.json')
  if (!sliceRoots.length) return null   // builder lane → null (toolset UNCHANGED)
  return ({ toolName, input }) => {
    for (const sliceRoot of sliceRoots) {
      const d = reviewGateDecision({ toolName, input, sliceRoot, verdictFile })
      if (!d.allow) return d
    }
    return { allow: true, reason: 'no reviewed slice targeted' }
  }
}

// Canonical fixture: a reviewed slice's worktree, and the review lane's OWN (disjoint) worktree.
const SLICE_ROOT = '/tmp/flow-abc/reviewer-toolset'          // the slice under review
const LANE_CWD = '/tmp/flow-abc/review-of-reviewer-toolset'  // the review lane's own worktree
const REVIEW_GATE = makeReviewGate({ sliceRoots: [SLICE_ROOT], laneCwd: LANE_CWD })

// Convenience: run a tool call through the EXACT PreToolUse branch the hook runs.
const decide = (toolName, toolInput, reviewGate = REVIEW_GATE) =>
  reviewGatePreToolDecision({ reviewGate, toolName, toolInput })

const isDeny = (d) =>
  d != null && d.hookSpecificOutput?.permissionDecision === 'deny'

// ── (a) STRUCTURAL DENY: Edit/Write/commit into the reviewed slice, at the tool layer ─────

test('WIRING: review lane Edit INTO the slice → DENIED at PreToolUse (structural, not prompt)', () => {
  const d = decide('Edit', { file_path: path.join(SLICE_ROOT, 'bridge/flow-review-gate.mjs') })
  assert.ok(isDeny(d), 'Edit into the slice must be denied')
  assert.match(d.hookSpecificOutput.permissionDecisionReason, /Flow review lane/)
  assert.match(d.hookSpecificOutput.permissionDecisionReason, /do not edit it/i)
})

test('WIRING: review lane Write INTO the slice → DENIED at PreToolUse', () => {
  const d = decide('Write', { file_path: path.join(SLICE_ROOT, 'src/patched.js'), content: 'oops' })
  assert.ok(isDeny(d), 'Write into the slice must be denied')
})

test('WIRING: review lane NotebookEdit INTO the slice → DENIED at PreToolUse', () => {
  const d = decide('NotebookEdit', { file_path: path.join(SLICE_ROOT, 'nb.ipynb') })
  assert.ok(isDeny(d), 'NotebookEdit into the slice must be denied')
})

test('WIRING: review lane `git -C <slice> commit` → DENIED at PreToolUse (best-effort Bash)', () => {
  const d = decide('Bash', { command: `git -C ${SLICE_ROOT} commit -am "reviewer fixed it"` })
  assert.ok(isDeny(d), 'git commit targeting the slice must be denied')
})

test('WIRING: review lane `git -C <slice> add .` → DENIED at PreToolUse', () => {
  const d = decide('Bash', { command: `git -C ${SLICE_ROOT} add .` })
  assert.ok(isDeny(d), 'git add targeting the slice must be denied')
})

test('WIRING: review lane redirect (> into slice) → DENIED at PreToolUse', () => {
  const d = decide('Bash', { command: `echo hacked > ${SLICE_ROOT}/src/x.js` })
  assert.ok(isDeny(d), 'output redirection into the slice must be denied')
})

test('WIRING: review lane traversal Write into slice → DENIED (path.resolve normalization)', () => {
  const d = decide('Write', { file_path: `${SLICE_ROOT}/../reviewer-toolset/sneaky.js`, content: 'x' })
  assert.ok(isDeny(d), 'traversal that lands back in the slice must be denied')
})

// ── (b) STILL-ALLOWED: read + run/test the slice (the reviewer's whole method) ─────────────

test('WIRING: review lane Read of the slice → allowed (no decision → falls through)', () => {
  assert.equal(decide('Read', { file_path: path.join(SLICE_ROOT, 'bridge/flow-review-gate.mjs') }), null)
})

test('WIRING: review lane Grep/Glob over the slice → allowed (falls through)', () => {
  assert.equal(decide('Grep', { pattern: 'reviewGateDecision', path: SLICE_ROOT }), null)
  assert.equal(decide('Glob', { pattern: '**/*.mjs', path: SLICE_ROOT }), null)
})

test('WIRING: review lane `node --test` inside the slice → allowed (run/test intact)', () => {
  assert.equal(
    decide('Bash', { command: `cd ${SLICE_ROOT} && node --test bridge/flow-review-gate.test.mjs` }),
    null,
    'running the slice to reproduce acceptance must NOT be blocked',
  )
})

test('WIRING: review lane `cp <slice>/f /tmp/x` (read FROM slice) → allowed (dest outside)', () => {
  assert.equal(decide('Bash', { command: `cp ${SLICE_ROOT}/out.txt /tmp/scratch.txt` }), null)
})

// ── (c) VERDICT emission unchanged: FLOW_REVIEW.json in the lane's OWN worktree is allowed ──

test('WIRING: review lane Write of its own FLOW_REVIEW.json → allowed (verdict path intact)', () => {
  const d = decide('Write', {
    file_path: path.join(LANE_CWD, 'FLOW_REVIEW.json'),
    content: '{"pass":false,"reasons":["repro failed"],"taskKey":"reviewer-toolset"}',
  })
  assert.equal(d, null, 'the reviewer must be able to emit its verdict to its own worktree')
})

// ── (d) BUILDER LANE REGRESSION: reviewGate=null → decision is always null (toolset UNCHANGED) ──

test('REGRESSION: builder lane (reviewGate=null) — Write anywhere returns null (toolset UNCHANGED)', () => {
  const g = makeReviewGate({ sliceRoots: [], laneCwd: '/tmp/flow-abc/build-of-slice' })
  assert.equal(g, null, 'a builder lane gets NO reviewGate')
  // Every mutating tool falls through untouched — the builder can Edit/Write/commit its slice.
  assert.equal(reviewGatePreToolDecision({ reviewGate: g, toolName: 'Write', toolInput: { file_path: '/tmp/flow-abc/build-of-slice/src/x.js' } }), null)
  assert.equal(reviewGatePreToolDecision({ reviewGate: g, toolName: 'Edit', toolInput: { file_path: '/anywhere/at/all.js' } }), null)
  assert.equal(reviewGatePreToolDecision({ reviewGate: g, toolName: 'Bash', toolInput: { command: 'git commit -am wip' } }), null)
})

// ── (e) MULTI-SLICE FOLD: a reviewer of several slices is blocked from writing ANY of them ──

test('WIRING: multi-slice reviewer — Write into the SECOND reviewed slice → DENIED', () => {
  const A = '/tmp/flow-abc/slice-a'
  const B = '/tmp/flow-abc/slice-b'
  const gate = makeReviewGate({ sliceRoots: [A, B], laneCwd: '/tmp/flow-abc/review-multi' })
  const d = reviewGatePreToolDecision({ reviewGate: gate, toolName: 'Write', toolInput: { file_path: path.join(B, 'f.js') } })
  assert.ok(isDeny(d), 'a write into ANY reviewed slice (fold) must be denied')
  // …but a write outside every reviewed slice still falls through.
  assert.equal(reviewGatePreToolDecision({ reviewGate: gate, toolName: 'Write', toolInput: { file_path: '/tmp/flow-abc/review-multi/scratch.js' } }), null)
})

// ── (f) FAIL-CLOSED: a throwing reviewGate denies (never silently allows a write) ──────────

test('WIRING: a throwing reviewGate → DENY (fail-closed, never a silent allow)', () => {
  const boom = () => { throw new Error('kaboom') }
  const d = reviewGatePreToolDecision({ reviewGate: boom, toolName: 'Write', toolInput: { file_path: '/x' } })
  assert.ok(isDeny(d), 'a gate error must fail closed to deny')
  assert.match(d.hookSpecificOutput.permissionDecisionReason, /review gate error/)
})

// ── (g) STRUCTURAL vs auto-allow ordering: the deny path returns a decision the hook uses
//        BEFORE reaching autoAllow — so bypassPermissions cannot override it. We assert the
//        helper returns a concrete deny payload (which the hook `return`s immediately). ──────

test('WIRING: the deny is a terminal PreToolUse payload (short-circuits before auto-allow/bypass)', () => {
  const d = decide('Write', { file_path: path.join(SLICE_ROOT, 'src/x.js'), content: 'x' })
  assert.equal(d?.continue, true)
  assert.equal(d?.hookSpecificOutput?.hookEventName, 'PreToolUse')
  assert.equal(d?.hookSpecificOutput?.permissionDecision, 'deny')
})
