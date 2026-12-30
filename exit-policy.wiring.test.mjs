import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const source = fs.readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')

test('the auto-update restart uses the restart exit code', () => {
  const block = source.slice(source.indexOf('const applyIfIdle = () =>'), source.indexOf('const check = async () =>'))
  assert.match(block, /shutdown\(UPDATE_RESTART_EXIT_CODE, false\)/)
})

test('a terminal exit goes through the stop rule', () => {
  assert.match(source, /if \(stopsBridgeOnTermExit\(\{ attached, headless, terminals: terms\.size, agents: sessions\.size \}\)\) shutdown\(\)/)
})

test('a review lane that cannot be pinned returns its machine slot', () => {
  const at = source.indexOf('return okText(`Review lane was not opened')
  const block = source.slice(source.lastIndexOf('catch (error)', at), at)
  assert.match(block, /releaseHostLane\(newId\)/)
  assert.match(block, /delete termNames\[newId\]/)
})
