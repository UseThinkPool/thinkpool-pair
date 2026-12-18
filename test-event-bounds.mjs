import assert from 'node:assert/strict'
import { boundStructuredEvent, boundStructuredLog, STRUCTURED_EVENT_CAP, STRUCTURED_LOG_BYTE_CAP } from './event-bounds.mjs'

const small = { kind: 'assistant', cid: 'small', blocks: [{ type: 'text', text: 'ok' }] }
assert.equal(boundStructuredEvent(small), small, 'small events stay allocation-free')

const edit = {
  kind: 'assistant', cid: 'edit', seq: 42, ts: 1,
  blocks: [{ type: 'tool_use', id: 'call-1', name: 'Edit', input: { edits: [{ file_path: '/tmp/a.jsx', old_string: 'a'.repeat(600_000), new_string: 'b'.repeat(600_000) }] } }],
}
const editBytes = JSON.stringify(edit).length
const boundedEdit = boundStructuredEvent(edit)
assert.ok(JSON.stringify(boundedEdit).length <= STRUCTURED_EVENT_CAP, 'assistant tool input is hard-bounded')
assert.equal(boundedEdit.blocks[0].name, 'Edit', 'tool name survives bounding')
assert.equal(boundedEdit.blocks[0].id, 'call-1', 'tool id survives bounding')
assert.equal(boundedEdit.cid, 'edit', 'event identity survives bounding')
assert.equal(JSON.stringify(edit).length, editBytes, 'original event is not mutated')

const result = { kind: 'tool_result', cid: 'result', seq: 43, toolUseId: 'call-1', content: [{ type: 'text', text: 'r'.repeat(1_100_000) }] }
const boundedResult = boundStructuredEvent(result)
assert.ok(JSON.stringify(boundedResult).length <= STRUCTURED_EVENT_CAP, 'tool result is hard-bounded')
assert.equal(boundedResult.toolUseId, 'call-1', 'tool-result linkage survives bounding')

const fatLog = Array.from({ length: 240 }, (_, index) => ({
  kind: 'tool_result', cid: `fat-${index}`, seq: index + 1, content: 'z'.repeat(100_000),
}))
const boundedLog = boundStructuredLog(fatLog)
assert.ok(JSON.stringify(boundedLog).length <= STRUCTURED_LOG_BYTE_CAP + 1000, 'whole restart log is byte-bounded')
assert.equal(boundedLog.at(-1).seq, 240, 'whole-log bounding keeps the newest event')
assert.ok(boundedLog.length < fatLog.length, 'whole-log bounding evicts only the archived head')

process.stdout.write('event-bounds: ok\n')
