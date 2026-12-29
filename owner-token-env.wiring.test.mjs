import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

test('the owner token leaves the environment before anything can be started with it', () => {
  const source = fs.readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
  assert.match(source, /let codeAuthToken = process\.env\.TP_ACCESS_TOKEN \|\| null\n(?:\/\/.*\n)*delete process\.env\.TP_ACCESS_TOKEN\n/)
  assert.equal(source.match(/process\.env\.TP_ACCESS_TOKEN/g).length, 2)
})
