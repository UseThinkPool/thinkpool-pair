import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { AcpClient } from './acp-client.mjs'

const fake = fileURLToPath(new URL('./fixtures/fake-acp-server.mjs', import.meta.url))

test('ACP client keeps JSON protocol on stdout and diagnostics on stderr', async () => {
  let stderr = ''
  const client = new AcpClient({ command: process.execPath, args: [fake], onStderr: (text) => { stderr += text } })
  client.start()
  const initialized = await client.request('initialize', { protocolVersion: 1 })
  const session = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
  assert.equal(initialized.protocolVersion, 1)
  assert.match(session.sessionId, /^fake-/)
  assert.match(stderr, /diagnostic channel/)
  client.end()
})

test('ACP client services permission requests and receives streamed updates', async () => {
  const updates = []
  const client = new AcpClient({
    command: process.execPath, args: [fake],
    onNotification: (method, params) => updates.push({ method, params }),
    onRequest: async (method) => {
      assert.equal(method, 'session/request_permission')
      return { outcome: { outcome: 'selected', optionId: 'allow_once' } }
    },
  })
  client.start()
  await client.request('initialize', { protocolVersion: 1 })
  const session = await client.request('session/new', { cwd: process.cwd(), mcpServers: [] })
  const result = await client.request('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'permission' }] }, 0)
  assert.equal(result.stopReason, 'end_turn')
  assert.ok(updates.some((event) => event.params.update.sessionUpdate === 'tool_call'))
  assert.ok(updates.some((event) => event.params.update.sessionUpdate === 'usage_update'))
  client.end()
})

test('ACP client fails closed on malformed stdout', async () => {
  const client = new AcpClient({ command: process.execPath, args: [fake], env: { ...process.env, FAKE_ACP_MALFORMED: '1' } })
  client.start()
  await assert.rejects(client.request('initialize', { protocolVersion: 1 }), /non-JSON protocol data/)
  assert.equal(client.alive, false)
})

test('ACP client fails closed on object-shaped non-JSON-RPC stdout', async () => {
  const client = new AcpClient({ command: process.execPath, args: [fake], env: { ...process.env, FAKE_ACP_INVALID_RPC: '1' } })
  client.start()
  await assert.rejects(client.request('initialize', { protocolVersion: 1 }), /invalid JSON-RPC protocol data/)
  assert.equal(client.alive, false)
})
