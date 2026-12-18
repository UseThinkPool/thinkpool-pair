import assert from 'node:assert/strict'
import test from 'node:test'
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { z } from 'zod'
import { startCodexMcpHttp, withMcpSessionFactory } from './codex-mcp-http.mjs'
import { buildCodexExecArgs } from './codex-session.mjs'

test('serves bridge-owned tools over private loopback MCP', async (t) => {
  const readOnlyExtras = { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } }
  const createSessionServer = () => createSdkMcpServer({
    name: 'thinkpool-test',
    version: '1.0.0',
    tools: [tool('read_terminal', 'read a sibling', { terminal: z.string().optional() }, async ({ terminal }) => ({
      content: [{ type: 'text', text: `sibling:${terminal || 'list'}` }],
    }), readOnlyExtras)],
  })
  const sdkServer = withMcpSessionFactory(createSessionServer)
  let endpoint
  try { endpoint = await startCodexMcpHttp({ sdkServer }) }
  catch (error) {
    // Managed agent sandboxes may forbid listen(2). Production bridges and CI
    // hosts run outside that restriction; keep the live handshake there.
    if (error?.code === 'EPERM') return t.skip('sandbox forbids loopback listeners')
    throw error
  }
  const first = new Client({ name: 'codex-test-1', version: '1.0.0' })
  const second = new Client({ name: 'codex-test-2', version: '1.0.0' })
  try {
    await first.connect(new StreamableHTTPClientTransport(new URL(endpoint.url)))
    const firstListed = await first.listTools()
    assert.deepEqual(firstListed.tools.map((t) => t.name), ['read_terminal'])
    assert.deepEqual(firstListed.tools[0].annotations, readOnlyExtras.annotations)

    // A new Codex child (App Server fallback, exec resume, or Hermes recovery)
    // initializes the same private lane endpoint with a fresh protocol session.
    await second.connect(new StreamableHTTPClientTransport(new URL(endpoint.url)))
    const secondListed = await second.listTools()
    assert.deepEqual(secondListed.tools.map((t) => t.name), ['read_terminal'])
    assert.deepEqual(secondListed.tools[0].annotations, readOnlyExtras.annotations)
    const result = await second.callTool({ name: 'read_terminal', arguments: { terminal: 't5' } })
    assert.equal(result.content[0].text, 'sibling:t5')

    await assert.rejects(first.listTools())
    const missing = await fetch(endpoint.url.replace(/\/mcp\/.+$/, '/wrong'))
    assert.equal(missing.status, 404)
  } finally {
    await first.close().catch(() => {})
    await second.close().catch(() => {})
    await endpoint.close()
  }
})

test('replacement MCP client is not blocked by a wedged old-session close', async (t) => {
  let created = 0
  const createSessionServer = () => {
    created++
    const server = createSdkMcpServer({
      name: 'thinkpool-handoff-test',
      version: '1.0.0',
      tools: [tool('ping', 'ping', {}, async () => ({ content: [{ type: 'text', text: 'pong' }] }))],
    })
    // withMcpSessionFactory eagerly creates one validator instance; the next
    // instance belongs to the first real client and reproduces the stuck close.
    if (created === 2) server.instance.close = () => new Promise(() => {})
    return server
  }
  const sdkServer = withMcpSessionFactory(createSessionServer)
  let endpoint
  try { endpoint = await startCodexMcpHttp({ sdkServer }) }
  catch (error) {
    if (error?.code === 'EPERM') return t.skip('sandbox forbids loopback listeners')
    throw error
  }
  const first = new Client({ name: 'codex-handoff-old', version: '1.0.0' })
  const second = new Client({ name: 'codex-handoff-new', version: '1.0.0' })
  try {
    await first.connect(new StreamableHTTPClientTransport(new URL(endpoint.url)))
    await Promise.race([
      endpoint.handoff(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('MCP handoff waited for old close')), 100)),
    ])
    await second.connect(new StreamableHTTPClientTransport(new URL(endpoint.url)))
    const result = await second.callTool({ name: 'ping', arguments: {} })
    assert.equal(result.content[0].text, 'pong')
    await assert.rejects(first.listTools())
  } finally {
    await first.close().catch(() => {})
    await second.close().catch(() => {})
    await endpoint.close()
  }
})

test('injects thinkpool MCP for fresh and resumed full-access Codex turns', () => {
  const fresh = buildCodexExecArgs({
    sandbox: 'danger-full-access',
    mcpUrl: 'http://127.0.0.1:4321/mcp/secret',
    prompt: 'continue',
  })
  const resumed = buildCodexExecArgs({
    sessionId: 'thread-123',
    sandbox: 'danger-full-access',
    approvalPolicy: 'never',
    mcpUrl: 'http://127.0.0.1:4321/mcp/secret',
    prompt: 'continue',
  })
  for (const args of [fresh, resumed]) {
    assert.ok(args.includes('mcp_servers.thinkpool.url="http://127.0.0.1:4321/mcp/secret"'))
    assert.ok(args.includes('mcp_servers.thinkpool.required=true'))
  }
  // The URL alone is insufficient: a resumed workspace sandbox has network=false
  // and cannot reach even this private loopback server.
  assert.ok(resumed.includes('--dangerously-bypass-approvals-and-sandbox'))
})

test('does not require thinkpool MCP without a room endpoint', () => {
  const args = buildCodexExecArgs({ sandbox: 'danger-full-access', prompt: 'continue' })
  assert.ok(!args.some((arg) => arg.startsWith('mcp_servers.thinkpool.')))
})
