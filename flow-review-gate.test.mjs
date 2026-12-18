// thinkpool Flow — S5 reviewer write-block gate tests.
// Spec: docs/specs/2026-06-30-flow-build-s5-reviewer-writeblock.md
// Run: node --test bridge/flow-review-gate.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  realpathSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { reviewGateDecision } from './review-gate.mjs'

// ── helpers ───────────────────────────────────────────────────────────────────

// Create a real temp dir (realpath-resolved so macOS /tmp→/private/tmp is handled).
function makeSlice (prefix = 'tp-gate-slice-') {
  const d = mkdtempSync(join(tmpdir(), prefix))
  // Resolve canonical path so sliceRoot comparisons match on macOS
  return realpathSync(d)
}

function makeOutside (prefix = 'tp-gate-out-') {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)))
}

// ── File-write tool tests ─────────────────────────────────────────────────────

test('DENY Edit to a slice file', () => {
  const sliceRoot = makeSlice()
  const res = reviewGateDecision({
    toolName: 'Edit',
    input: { file_path: join(sliceRoot, 'src', 'main.js') },
    sliceRoot,
    verdictFile: join(makeOutside(), 'FLOW_REVIEW.json'),
  })
  assert.equal(res.allow, false, `expected deny but got: ${res.reason}`)
  assert.match(res.reason, /inside sliceRoot|denied/)
})

test('DENY Write to a slice file', () => {
  const sliceRoot = makeSlice()
  const res = reviewGateDecision({
    toolName: 'Write',
    input: { file_path: join(sliceRoot, 'index.js') },
    sliceRoot,
    verdictFile: join(makeOutside(), 'FLOW_REVIEW.json'),
  })
  assert.equal(res.allow, false, `expected deny but got: ${res.reason}`)
})

test('ALLOW Write to verdictFile (FLOW_REVIEW.json)', () => {
  const sliceRoot = makeSlice()
  const outside = makeOutside()
  const verdictFile = join(outside, 'FLOW_REVIEW.json')
  const res = reviewGateDecision({
    toolName: 'Write',
    input: { file_path: verdictFile },
    sliceRoot,
    verdictFile,
  })
  assert.equal(res.allow, true, `expected allow but got: ${res.reason}`)
  assert.match(res.reason, /verdictFile|FLOW_REVIEW/)
})

test('DENY Write to slice file via ../ traversal', () => {
  const sliceRoot = makeSlice()
  // Build an absolute path with a '..' that still resolves inside sliceRoot.
  // e.g. /tmp/tp-gate-slice-XXX/subdir/../evil.js  →  /tmp/tp-gate-slice-XXX/evil.js
  const traversalPath = join(sliceRoot, 'subdir', '..', 'evil.js')
  const res = reviewGateDecision({
    toolName: 'Write',
    input: { file_path: traversalPath },
    sliceRoot,
    verdictFile: join(makeOutside(), 'FLOW_REVIEW.json'),
  })
  assert.equal(res.allow, false, `expected deny (traversal) but got: ${res.reason}`)
  assert.match(res.reason, /inside sliceRoot|denied/)
})

test('DENY Write via a symlink whose real path is inside the slice', () => {
  const sliceRoot = makeSlice()
  const outside = makeOutside()

  // Create the real target inside sliceRoot so realpathSync can follow the link.
  mkdirSync(join(sliceRoot, 'src'), { recursive: true })
  writeFileSync(join(sliceRoot, 'src', 'target.js'), 'evil target')

  // Symlink outside the slice that points into it.
  const symlinkPath = join(outside, 'evil-link.js')
  symlinkSync(join(sliceRoot, 'src', 'target.js'), symlinkPath)

  const res = reviewGateDecision({
    toolName: 'Write',
    input: { file_path: symlinkPath },
    sliceRoot,
    verdictFile: join(outside, 'FLOW_REVIEW.json'),
  })
  assert.equal(res.allow, false, `expected deny (symlink) but got: ${res.reason}`)
  assert.match(res.reason, /symlink|inside sliceRoot/)
})

// ── Read-only tool tests ──────────────────────────────────────────────────────

test('ALLOW Read of a slice file', () => {
  const sliceRoot = makeSlice()
  const res = reviewGateDecision({
    toolName: 'Read',
    input: { file_path: join(sliceRoot, 'src', 'main.js') },
    sliceRoot,
  })
  assert.equal(res.allow, true, `expected allow but got: ${res.reason}`)
  assert.match(res.reason, /read-only/)
})

test('ALLOW Grep of a slice file', () => {
  const sliceRoot = makeSlice()
  const res = reviewGateDecision({
    toolName: 'Grep',
    input: { pattern: 'foo', path: join(sliceRoot, 'src') },
    sliceRoot,
  })
  assert.equal(res.allow, true, `expected allow but got: ${res.reason}`)
})

// ── Bash tests ────────────────────────────────────────────────────────────────

test('ALLOW Bash: node --test (test runner)', () => {
  const sliceRoot = makeSlice()
  const res = reviewGateDecision({
    toolName: 'Bash',
    input: { command: 'node --test bridge/flow-review.test.js' },
    sliceRoot,
  })
  assert.equal(res.allow, true, `expected allow but got: ${res.reason}`)
})

test('DENY Bash: echo redirection into slice (echo x > <slice>/f)', () => {
  const sliceRoot = makeSlice()
  const cmd = `echo x > ${sliceRoot}/file.txt`
  const res = reviewGateDecision({
    toolName: 'Bash',
    input: { command: cmd },
    sliceRoot,
  })
  assert.equal(res.allow, false, `expected deny but got: ${res.reason}`)
  assert.match(res.reason, /redirection|sliceRoot/)
})

test('DENY Bash: git -C <slice> commit', () => {
  const sliceRoot = makeSlice()
  const cmd = `git -C ${sliceRoot} commit -m "sneaky fix"`
  const res = reviewGateDecision({
    toolName: 'Bash',
    input: { command: cmd },
    sliceRoot,
  })
  assert.equal(res.allow, false, `expected deny but got: ${res.reason}`)
  assert.match(res.reason, /git|sliceRoot/)
})

test('DENY Bash: sed -i targeting a slice file', () => {
  const sliceRoot = makeSlice()
  const cmd = `sed -i 's/old/new/g' ${sliceRoot}/src/main.js`
  const res = reviewGateDecision({
    toolName: 'Bash',
    input: { command: cmd },
    sliceRoot,
  })
  assert.equal(res.allow, false, `expected deny but got: ${res.reason}`)
  assert.match(res.reason, /sed -i|sliceRoot/)
})

test('ALLOW Bash: write to /tmp (outside the slice)', () => {
  const sliceRoot = makeSlice()
  // /tmp/output.txt is in /tmp but not under sliceRoot (which is /tmp/tp-gate-slice-XXX/)
  // Even on macOS where /tmp → /private/tmp: /tmp/output.txt is outside /private/tmp/slice-XXX/
  const outside = makeOutside()
  const cmd = `echo result > ${join(outside, 'output.txt')}`
  const res = reviewGateDecision({
    toolName: 'Bash',
    input: { command: cmd },
    sliceRoot,
  })
  assert.equal(res.allow, true, `expected allow (outside slice) but got: ${res.reason}`)
})

test('ALLOW Bash: benign ls and cat (no mutation)', () => {
  const sliceRoot = makeSlice()

  const ls = reviewGateDecision({
    toolName: 'Bash',
    input: { command: `ls ${sliceRoot}` },
    sliceRoot,
  })
  assert.equal(ls.allow, true, `ls expected allow but got: ${ls.reason}`)

  const cat = reviewGateDecision({
    toolName: 'Bash',
    input: { command: `cat ${sliceRoot}/README.md` },
    sliceRoot,
  })
  assert.equal(cat.allow, true, `cat expected allow but got: ${cat.reason}`)
})

// ── B4/B5: verdictFile inside sliceRoot ──────────────────────────────────────

test('DENY Write to verdictFile inside sliceRoot — file does NOT exist (B4 regression)', () => {
  const sliceRoot = makeSlice()
  // verdictFile deliberately placed inside sliceRoot — this is a misconfiguration.
  // File does not exist: the old ENOENT catch path was incorrectly returning ALLOW.
  const verdictFile = join(sliceRoot, 'FLOW_REVIEW.json')
  const res = reviewGateDecision({
    toolName: 'Write',
    input: { file_path: verdictFile },
    sliceRoot,
    verdictFile,
  })
  assert.equal(res.allow, false, `B4: verdictFile inside sliceRoot (non-existent) should be denied, got: ${res.reason}`)
  assert.match(res.reason, /inside sliceRoot|denied/)
})

test('DENY Write to verdictFile inside sliceRoot — file exists (B5 regression)', () => {
  const sliceRoot = makeSlice()
  const verdictFile = join(sliceRoot, 'FLOW_REVIEW.json')
  // Create the file so realpathSync can resolve it (confirms the symlink path still denies).
  writeFileSync(verdictFile, '{}')
  const res = reviewGateDecision({
    toolName: 'Write',
    input: { file_path: verdictFile },
    sliceRoot,
    verdictFile,
  })
  assert.equal(res.allow, false, `B5: verdictFile inside sliceRoot (exists) should be denied, got: ${res.reason}`)
  assert.match(res.reason, /inside sliceRoot|denied/)
})

// ── C5: cp/mv destination-only check ─────────────────────────────────────────

test('ALLOW Bash: cp FROM slice to outside (C5 regression — was wrongly denied)', () => {
  const sliceRoot = makeSlice()
  const outside = makeOutside()
  // Reading FROM the slice is a legitimate reviewer action.
  const cmd = `cp ${join(sliceRoot, 'main.js')} ${join(outside, 'copy.js')}`
  const res = reviewGateDecision({
    toolName: 'Bash',
    input: { command: cmd },
    sliceRoot,
  })
  assert.equal(res.allow, true, `C5: cp FROM slice should be allowed, got: ${res.reason}`)
})

test('DENY Bash: cp TO slice from outside (C5 — destination check)', () => {
  const sliceRoot = makeSlice()
  const outside = makeOutside()
  const cmd = `cp ${join(outside, 'patch.js')} ${join(sliceRoot, 'main.js')}`
  const res = reviewGateDecision({
    toolName: 'Bash',
    input: { command: cmd },
    sliceRoot,
  })
  assert.equal(res.allow, false, `C5: cp TO slice should be denied, got: ${res.reason}`)
  assert.match(res.reason, /cp|sliceRoot|denied/)
})

// ── D1/D2: quoted redirect paths ──────────────────────────────────────────────

test('DENY Bash: double-quoted redirect into slice (D1 regression)', () => {
  const sliceRoot = makeSlice()
  // Previously the redirect regex char-class excluded quotes, so the path was not captured.
  const cmd = `echo x > "${join(sliceRoot, 'f')}"`
  const res = reviewGateDecision({
    toolName: 'Bash',
    input: { command: cmd },
    sliceRoot,
  })
  assert.equal(res.allow, false, `D1: double-quoted redirect to slice should be denied, got: ${res.reason}`)
  assert.match(res.reason, /redirection|sliceRoot/)
})

test('DENY Bash: single-quoted redirect into slice (D2 regression)', () => {
  const sliceRoot = makeSlice()
  const cmd = `echo x > '${join(sliceRoot, 'f')}'`
  const res = reviewGateDecision({
    toolName: 'Bash',
    input: { command: cmd },
    sliceRoot,
  })
  assert.equal(res.allow, false, `D2: single-quoted redirect to slice should be denied, got: ${res.reason}`)
  assert.match(res.reason, /redirection|sliceRoot/)
})

// ── B6/B7: symlinked-parent + dangling-verdict-symlink bypass (adversarial reject) ──────────
// The old ENOENT catch paths (for a not-yet-created write target and a not-yet-created
// verdictFile) realpath-resolved only the WHOLE path — which throws ENOENT and fell through to
// ALLOW, never resolving a symlinked ANCESTOR directory or a dangling leaf symlink. So a
// reviewer could write through its own scratch symlink INTO the slice. Both must now DENY.

test('DENY Write through a symlinked DIRECTORY component into the slice (B6 — parent-symlink bypass)', () => {
  const sliceRoot = makeSlice()
  const laneCwd = makeOutside('tp-gate-lane-')
  // Reviewer creates a symlink IN ITS OWN scratch pointing at the slice (allowed to create).
  const scratch = join(laneCwd, 'scratch')
  mkdirSync(scratch, { recursive: true })
  const link = join(scratch, 'link')
  symlinkSync(sliceRoot, link)          // scratch/link → sliceRoot
  // Then Write to a NOT-YET-CREATED file THROUGH that symlink: lands at <sliceRoot>/PWNED.js.
  const target = join(link, 'PWNED.js')
  const res = reviewGateDecision({
    toolName: 'Write',
    input: { file_path: target },
    sliceRoot,
    verdictFile: join(laneCwd, 'FLOW_REVIEW.json'),
  })
  assert.equal(res.allow, false, `B6: symlinked-parent write into slice must be denied, got: ${res.reason}`)
  assert.match(res.reason, /symlinked path component|inside sliceRoot|denied/)
})

test('DENY Write to a DANGLING verdict symlink resolving into the slice (B7 — dangling-symlink bypass)', () => {
  const sliceRoot = makeSlice()
  const laneCwd = makeOutside('tp-gate-lane-')
  const scratch = join(laneCwd, 'scratch')
  mkdirSync(scratch, { recursive: true })
  const verdictFile = join(scratch, 'FLOW_REVIEW.json')
  // Dangling symlink: FLOW_REVIEW.json → <sliceRoot>/evil.js (target does not exist yet).
  symlinkSync(join(sliceRoot, 'evil.js'), verdictFile)
  const res = reviewGateDecision({
    toolName: 'Write',
    input: { file_path: verdictFile },
    sliceRoot,
    verdictFile,
  })
  assert.equal(res.allow, false, `B7: dangling verdict symlink into slice must be denied, got: ${res.reason}`)
  assert.match(res.reason, /symlinked path component|inside sliceRoot|denied/)
})

test('ALLOW Write of a legit NEW file in the reviewer\'s own scratch (B6/B7 must not over-block)', () => {
  const sliceRoot = makeSlice()
  const laneCwd = makeOutside('tp-gate-lane-')
  const scratch = join(laneCwd, 'scratch')
  mkdirSync(scratch, { recursive: true })
  // Brand-new file, no symlink, entirely outside sliceRoot — a legit reviewer scratch write.
  const target = join(scratch, 'notes.txt')
  const res = reviewGateDecision({
    toolName: 'Write',
    input: { file_path: target },
    sliceRoot,
    verdictFile: join(laneCwd, 'FLOW_REVIEW.json'),
  })
  assert.equal(res.allow, true, `legit new-file-in-scratch must be allowed, got: ${res.reason}`)
})

test('ALLOW Write of the reviewer\'s own REAL FLOW_REVIEW.json verdict (B6/B7 must not over-block)', () => {
  const sliceRoot = makeSlice()
  const laneCwd = makeOutside('tp-gate-lane-')
  // A real (non-symlinked) verdict file in the lane's OWN worktree, outside the slice.
  const verdictFile = join(laneCwd, 'FLOW_REVIEW.json')
  const res = reviewGateDecision({
    toolName: 'Write',
    input: { file_path: verdictFile },
    sliceRoot,
    verdictFile,
  })
  assert.equal(res.allow, true, `real verdict write must be allowed, got: ${res.reason}`)
  assert.match(res.reason, /verdictFile|FLOW_REVIEW/)
})

// ── Unknown tool tests ────────────────────────────────────────────────────────

test('DENY unknown tool (conservative default)', () => {
  const sliceRoot = makeSlice()
  const res = reviewGateDecision({
    toolName: 'SomeNewTool',
    input: {},
    sliceRoot,
  })
  assert.equal(res.allow, false, `expected deny but got: ${res.reason}`)
  assert.match(res.reason, /Unknown tool|denied/)
})

// ── Edge-case / guard tests ───────────────────────────────────────────────────

test('DENY when sliceRoot is not provided', () => {
  const res = reviewGateDecision({
    toolName: 'Read',
    input: { file_path: '/some/file.js' },
    sliceRoot: '',
  })
  assert.equal(res.allow, false)
  assert.match(res.reason, /sliceRoot not provided/)
})

test('DENY Write with no file_path', () => {
  const sliceRoot = makeSlice()
  const res = reviewGateDecision({
    toolName: 'Write',
    input: {},
    sliceRoot,
  })
  assert.equal(res.allow, false)
  assert.match(res.reason, /no file_path|denied/)
})
