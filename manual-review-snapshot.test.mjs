import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const bridge = fs.readFileSync(path.join(here, 'bridge.mjs'), 'utf8')

test('manual review dispatch pins the parent HEAD and exposes only pinned source readers', () => {
  assert.match(bridge, /function immutableReviewSnapshot\(cwd, taskKey = 'parent'\)/)
  assert.match(bridge, /rev-parse', '--verify', 'HEAD\^\{commit\}/)
  assert.match(bridge, /manualReviewSnapshots = \[immutableReviewSnapshot\(entry\.cwd \|\| process\.cwd\(\)\)\]/)
  assert.match(bridge, /flowReviewSnapshots: manualReviewSnapshots/)
  assert.match(bridge, /'read_review_file'/)
  assert.match(bridge, /readReviewFile\(\{ target: args\?\.target, filePath: args\?\.path, snapshots: entry\.flowReviewSnapshots \}\)/)
  const readTool = bridge.slice(bridge.indexOf("'read_review_file'"), bridge.indexOf("'run_review_check'"))
  const checkTool = bridge.slice(bridge.indexOf("'run_review_check'"), bridge.indexOf("'run_review_check'") + 1400)
  assert.match(readTool, /IMMUTABLE_REVIEW_READ_TOOL_EXTRAS/)
  assert.doesNotMatch(readTool, /UNSANDBOXED_REVIEW_CHECK_TOOL_EXTRAS/)
  assert.match(checkTool, /UNSANDBOXED_REVIEW_CHECK_TOOL_EXTRAS/)
  assert.doesNotMatch(checkTool, /IMMUTABLE_REVIEW_READ_TOOL_EXTRAS/)
})
