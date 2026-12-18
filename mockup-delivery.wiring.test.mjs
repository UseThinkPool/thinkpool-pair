import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

test('bridge flushes queued mockups from the ordered result tail, then clears them on lane close', () => {
  const source = fs.readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
  const emitStart = source.indexOf('const emitTail = (e) => {')
  const emitEnd = source.indexOf('// A tool_result carrying', emitStart)
  const emitTail = source.slice(emitStart, emitEnd)
  assert.match(emitTail, /bcast\('code-event',[\s\S]*mockupDeliveries\.flush\(id\)/)
  assert.match(emitTail, /mockupDeliveryBoundary/)

  const closeStart = source.indexOf('function endStructured(id, closeReceipt = null)')
  assert.notEqual(closeStart, -1, 'structured close implementation must be present')
  const closeEnd = source.indexOf('function pendingResolution', closeStart)
  assert.match(source.slice(closeStart, closeEnd), /mockupDeliveries\.clear\(id\)/)
})
