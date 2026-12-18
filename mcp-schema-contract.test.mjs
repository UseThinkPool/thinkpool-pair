// mcp-schema-contract.test.mjs — regression gate for the 2026-09-04 codex lane deaths.
//
// Incident: agent SDK 0.3.252–0.3.259 drive zod v4's recordProcessor with a
// conversion ctx lacking `deferred`, so project_intelligence's
// z.record(z.string(), z.unknown()) outputSchema made tools/list return JSON-RPC
// -32603 "Cannot read properties of undefined (reading 'push')" — codex treats
// thinkpool as a REQUIRED MCP server, so every lane died at session init with no
// usable error in the room (lane cbe25da9; Max's 0.7.429 rollback was the A/B
// proof). The fix replaced the record with z.object({}).catchall(z.unknown()).
//
// This gate keeps that class of failure from ever shipping again, on three axes:
//   1. SOURCE: bridge.mjs's zod construct inventory is derived from source and
//      must contain no `record` call and nothing without a fixture.
//   2. BEHAVIOR: every fixture construct (plus the incident sentinel) is
//      registered on a REAL createSdkMcpServer instance — inputSchema AND
//      outputSchema — and must survive tools/list through a real MCP client.
//      RED proven out-of-band: a z.record fixture on SDK 0.3.259 throws
//      "MCP error -32603: Cannot read properties of undefined (reading 'push')"
//      from exactly this client.listTools() call.
//   3. SHIPPED SMOKE: node sdk-smoke.mjs must PASS here, so the boot admission
//      gate that protects installed runtimes provably works.
//
// The source-inventory section self-skips under TP_PACKED_ARTIFACT=1 (minified
// artifacts have no readable `z.` aliases); the behavioral sections always run.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { fixtureToolRegistrations, sentinelToolRegistration, MCP_SCHEMA_FIXTURES } from './mcp-schema-fixture.mjs'

const BRIDGE = dirname(fileURLToPath(import.meta.url))
const PACKED = process.env.TP_PACKED_ARTIFACT === '1'

// Remove // and /* */ comments WITHOUT regex stripping: bridge.mjs contains
// strings and regex literals with phantom comment delimiters (a stray /* inside
// one swallows live code and silently shrinks the inventory). This scanner tracks
// string/template state; template and regex contents are stripped too, which is
// fail-closed — a construct used only inside a template literal goes ungated,
// and tool schemas are never built there.
function stripComments(src) {
  let out = ''
  let i = 0
  const n = src.length
  while (i < n) {
    const c = src[i]
    if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i += 1; continue }
    if (c === '/' && src[i + 1] === '*') { i += 2; while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1; i += 2; continue }
    if (c === "'" || c === '"' || c === '`') {
      const quote = c
      out += ' '
      i += 1
      while (i < n && src[i] !== quote) { if (src[i] === '\\') i += 1; i += 1 }
      i += 1
      continue
    }
    out += c
    i += 1
  }
  return out
}

// The same conversion path production uses: register tools on a real SDK server,
// connect a real MCP client over the in-memory transport pair, list tools.
async function listToolsThroughSdkServer(registrations) {  const s = createSdkMcpServer({
    name: 'thinkpool', version: '1.0.0',
    tools: [tool('ping', 'probe', { q: z.string() }, async () => ({ content: [{ type: 'text', text: 'ok' }] }))],
  })
  for (const reg of registrations) {
    s.instance.registerTool(reg.name, reg, async () => ({ content: [{ type: 'text', text: 'ok' }] }))
  }
  const client = new Client({ name: 'mcp-schema-contract', version: '0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await Promise.all([client.connect(clientTransport), s.instance.connect(serverTransport)])
  try { return await client.listTools() } finally { await client.close().catch(() => {}); await s.instance.close().catch(() => {}) }
}

if (!PACKED) {
  test('bridge.mjs construct inventory: z.record banned, every construct has a fixture', () => {
    const src = stripComments(readFileSync(join(BRIDGE, 'bridge.mjs'), 'utf8'))
    const inventory = [...new Set([...src.matchAll(/\bz\.([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]))].sort()
    assert.ok(inventory.length > 0, 'construct inventory came up empty — the extractor is broken, not the bridge')
    assert.ok(!inventory.includes('record'),
      `z.record( is banned from bridge.mjs tool schemas: agent SDK >=0.3.252 fails JSON-schema conversion with ` +
      `-32603 "reading 'push'" at tools/list, killing every required-MCP codex lane (2026-09-04). ` +
      `Use z.object({}).catchall(z.unknown()) instead. Inventory: ${inventory.join(', ')}`)
    const missing = inventory.filter((c) => !(c in MCP_SCHEMA_FIXTURES))
    assert.deepEqual(missing, [],
      `zod constructs used by bridge.mjs but absent from mcp-schema-fixture.mjs: ${missing.join(', ')}. ` +
      'Add fixtures so the tools/list gate (and sdk-smoke admission) covers them.')
    console.log(`   inventory (${inventory.length}): ${inventory.join(', ')}`)
  })
}

test('every fixture construct lists through the real SDK MCP path (input + output schema)', async () => {
  const registrations = fixtureToolRegistrations()
  assert.ok(registrations.length >= 8, 'fixture registry unexpectedly small — did someone gut it?')
  const listed = await listToolsThroughSdkServer(registrations)
  const byName = new Map(listed.tools.map((t) => [t.name, t]))
  for (const reg of registrations) {
    const t = byName.get(reg.name)
    assert.ok(t, `tools/list omitted ${reg.name}`)
    assert.ok(t.inputSchema && typeof t.inputSchema === 'object', `${reg.name} listed without inputSchema`)
    assert.ok(t.outputSchema && typeof t.outputSchema === 'object', `${reg.name} listed without outputSchema`)
  }
})

test('incident sentinel: the catchall replacement lists as an open object map', async () => {
  const listed = await listToolsThroughSdkServer([sentinelToolRegistration()])
  const t = listed.tools.find((x) => x.name === 'sentinel_record_shape')
  assert.ok(t, 'sentinel tool missing from tools/list')
  const items = t.outputSchema?.properties?.items
  assert.ok(items?.type === 'array' && items?.items?.type === 'object',
    `sentinel outputSchema drifted from an open object map: ${JSON.stringify(t.outputSchema)}`)
})

test('shipped sdk-smoke.mjs passes against the resolved SDK', () => {
  const r = spawnSync(process.execPath, [join(BRIDGE, 'sdk-smoke.mjs')], { encoding: 'utf8', timeout: 120000 })
  assert.equal(r.status, 0, `sdk-smoke failed (exit ${r.status}): ${r.stdout?.trim()} ${r.stderr?.trim()}`)
  assert.match(r.stdout || '', /^SMOKE:PASS:/m, `unexpected smoke output: ${r.stdout?.trim()}`)
})
