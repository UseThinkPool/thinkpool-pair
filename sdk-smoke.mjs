// sdk-smoke.mjs — agent-SDK compatibility smoke test.
//
// The bridge tracks @anthropic-ai/claude-agent-sdk on a caret (^0.3.x), so a
// restart can auto-pull a NEW SDK. Our own history (feedback_bridge_sdk_pin_no_bundle)
// is that the SDK's interrupt/turn API has broken between 0.3.x minors. This verifies
// the API SURFACE the bridge depends on — BEFORE the bridge commits to serving with a
// freshly-pulled SDK — so a bad one is caught + surfaced instead of silently breaking
// every turn.
//
// Deliberately CHEAP + OFFLINE: no Claude key, no network, no token spend. It checks
// that the SDK imports, query() constructs, the control methods the bridge calls
// (interrupt / setModel / setPermissionMode / supportedModels) exist as functions, and
// that MCP tool schemas built from every zod construct the bridge uses still convert
// and list over a real MCP client (2026-09-04: a caret bump made tools/list fatal).
// It does NOT run a real turn (that would cost tokens + need auth). A surface break —
// a removed/renamed method, an unconvertible schema — is the failure mode this guards;
// a subtle behavioural break still needs a live turn (out of scope for a boot gate).
//
// Runs as a SHORT-LIVED SUBPROCESS with a hard timeout, so a hung SDK import/construct
// = FAIL, never a hung bridge. One line to stdout: `SMOKE:PASS:<version>` /
// `SMOKE:FAIL:<version>:<reason>`. Exit 0 = pass, 1 = incompatible, 2 = timeout.

import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const HARD_TIMEOUT_MS = Math.max(4000, parseInt(process.env.TP_SDK_SMOKE_TIMEOUT, 10) || 12000)
const guard = setTimeout(() => { emit('FAIL', ver(), 'timeout importing/constructing the SDK'); process.exit(2) }, HARD_TIMEOUT_MS)

function emit(status, version, reason) {
  try { process.stdout.write(`SMOKE:${status}:${version || 'unknown'}${reason ? ':' + reason : ''}\n`) } catch { /* noop */ }
}
// Resolve the SDK's real version from wherever node just resolved the package (the
// caret pick), by walking up from its entry to the package.json with the right name.
function ver() {
  try {
    const require = createRequire(import.meta.url)
    let d = dirname(require.resolve('@anthropic-ai/claude-agent-sdk'))
    for (let i = 0; i < 8; i++) {
      try { const p = JSON.parse(readFileSync(join(d, 'package.json'), 'utf8')); if (p.name === '@anthropic-ai/claude-agent-sdk') return p.version } catch { /* keep walking */ }
      const up = dirname(d); if (up === d) break; d = up
    }
  } catch { /* unresolved */ }
  return 'unknown'
}

const version = ver()
try {
  const sdk = await import('@anthropic-ai/claude-agent-sdk')
  if (typeof sdk.query !== 'function') { emit('FAIL', version, 'query is not a function'); clearTimeout(guard); process.exit(1) }
  // eslint-disable-next-line require-yield -- deliberately empty: an async generator that ends immediately (the SDK's "no input" stream), never yields.
  async function* noInput() { return }   // ends immediately — never blocks the construct
  const q = sdk.query({ prompt: noInput(), options: { permissionMode: 'default' } })
  const need = ['interrupt', 'setModel', 'setPermissionMode', 'supportedModels']
  const missing = need.filter((m) => typeof q?.[m] !== 'function')
  try { q?.interrupt?.() } catch { /* don't leave it running */ }
  if (missing.length) { emit('FAIL', version, `missing methods: ${missing.join('/')}`); clearTimeout(guard); process.exit(1) }

  // MCP tool-schema conversion — the 2026-09-04 lane-killer class. SDK 0.3.252+
  // turned every codex tools/list into -32603 "reading 'push'" the moment a tool
  // schema used a zod construct its converter couldn't drive (then: z.record).
  // The bridge no longer uses z.record, but a caret bump can still pull an SDK
  // that breaks conversion of a construct we DO use. Handshake the full fixture
  // inventory (mcp-schema-fixture.mjs) through a real in-process MCP client and
  // require tools/list to return every tool — still offline, still milliseconds.
  try {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
    const { z } = await import('zod')
    const { createSdkMcpServer, tool } = sdk
    const { fixtureToolRegistrations, sentinelToolRegistration } = await import('./mcp-schema-fixture.mjs')
    if (typeof createSdkMcpServer !== 'function' || typeof tool !== 'function') { emit('FAIL', version, 'createSdkMcpServer/tool are not functions'); clearTimeout(guard); process.exit(1) }
    const build = () => {
      const s = createSdkMcpServer({
        name: 'thinkpool', version: '1.0.0',
        tools: [tool('ping', 'probe', { q: z.string() }, async () => ({ content: [{ type: 'text', text: 'ok' }] }))],
      })
      for (const reg of [...fixtureToolRegistrations(), sentinelToolRegistration()]) {
        s.instance.registerTool(reg.name, reg, async () => ({ content: [{ type: 'text', text: 'ok' }] }))
      }
      return s
    }
    const s = build()
    const client = new Client({ name: 'sdk-smoke', version: '0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([client.connect(clientTransport), s.instance.connect(serverTransport)])
    let listed
    try { listed = await client.listTools() } finally { await client.close().catch(() => {}); await s.instance.close().catch(() => {}) }
    const registrations = fixtureToolRegistrations()
    const expected = ['ping', ...registrations.map((reg) => reg.name), 'sentinel_record_shape']
    const got = new Set(listed?.tools?.map((t) => t?.name))
    const dropped = expected.filter((n) => !got.has(n))
    if (dropped.length || got.size !== expected.length) { emit('FAIL', version, `tools/list broken (dropped: ${dropped.join('/') || `${got.size}/${expected.length} listed`})`); clearTimeout(guard); process.exit(1) }
  } catch (e) {
    emit('FAIL', version, `MCP tools/list: ${(e?.message || e).toString().slice(0, 120)}`)
    clearTimeout(guard); process.exit(1)
  }

  emit('PASS', version)
  clearTimeout(guard); process.exit(0)
} catch (e) {
  emit('FAIL', version, `import/construct threw: ${(e?.message || e).toString().slice(0, 120)}`)
  clearTimeout(guard); process.exit(1)
}
