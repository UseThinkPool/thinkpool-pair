import test from 'node:test'
import assert from 'node:assert/strict'
import { stopsBridgeOnTermExit, UPDATE_RESTART_EXIT_CODE } from './exit-policy.mjs'
import { buildArtifact } from './service.mjs'

test('closing a browser-opened tab never stops the bridge', () => {
  assert.equal(stopsBridgeOnTermExit({ attached: false, terminals: 0, agents: 0 }), false)
  assert.equal(stopsBridgeOnTermExit({ attached: false, terminals: 0, agents: 3 }), false)
})

test('the command the bridge was started around ends it only when nothing else runs', () => {
  assert.equal(stopsBridgeOnTermExit({ attached: true, terminals: 0, agents: 0 }), true)
  assert.equal(stopsBridgeOnTermExit({ attached: true, terminals: 0, agents: 1 }), false)
  assert.equal(stopsBridgeOnTermExit({ attached: true, terminals: 1, agents: 0 }), false)
  assert.equal(stopsBridgeOnTermExit({ attached: true, headless: true, terminals: 0, agents: 0 }), false)
})

test('an update leaves with a code the installed services restart on', () => {
  assert.ok(UPDATE_RESTART_EXIT_CODE > 0 && UPDATE_RESTART_EXIT_CODE < 126)
  const mac = buildArtifact('darwin', { room: 'ROOMTEST', autoUpdate: true }).content
  assert.match(mac, /<key>SuccessfulExit<\/key><false\/>/)
  const linux = buildArtifact('linux', { room: 'ROOMTEST', autoUpdate: true }).content
  assert.match(linux, /^Restart=always$/m)
  assert.equal(linux.match(/^RestartPreventExitStatus=(.*)$/m)[1].split(/\s+/).includes(String(UPDATE_RESTART_EXIT_CODE)), false)
})
