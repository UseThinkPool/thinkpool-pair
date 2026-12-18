/* test-local-provider-live.mjs — LIVE local-LLM provider proof (2026-07-10).
   The loopback exception (providers.mjs validate()) exists so a user can run
   LM Studio / llama.cpp and point a Code lane at it. This proves the WHOLE
   path with a real SDK turn — not a unit test of validate():

     1. a local HTTP server on 127.0.0.1:<random port> speaks the Anthropic
        Messages API (streaming SSE), standing in for LM Studio / llama.cpp
     2. addProvider() accepts it over plain http with NO key (throwaway HOME)
     3. resolveProviderEnv() yields the lane env (placeholder auth token)
     4. @anthropic-ai/claude-agent-sdk query() runs a REAL turn against it and
        the assistant text comes back through the SDK event stream

   Network-free beyond loopback, no API key, no token spend. The mock returns a
   fixed marker string; the assertion is that the marker arrives via the SDK.
   Run: node test-local-provider-live.mjs   (exit 0 = PASS) */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'

const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-localllm-'))
process.env.HOME = TMP_HOME
process.env.USERPROFILE = TMP_HOME
const P = await import('./providers.mjs')

const MARKER = 'LOCAL-LLM-TURN-OK-7391'
const line = (s) => process.stdout.write(s + '\n')
const sseEvent = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`

// 1. The stand-in local model server — Anthropic Messages API, streaming.
let sawMessages = 0
let lastAuth = null
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    if (req.method === 'POST' && req.url.startsWith('/v1/messages') && !req.url.includes('count_tokens')) {
      sawMessages++
      lastAuth = req.headers.authorization || req.headers['x-api-key'] || null
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(sseEvent('message_start', { message: { id: 'msg_local_1', type: 'message', role: 'assistant', model: 'qwen3-coder-local', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }))
      res.write(sseEvent('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }))
      res.write(sseEvent('content_block_delta', { index: 0, delta: { type: 'text_delta', text: MARKER } }))
      res.write(sseEvent('content_block_stop', { index: 0 }))
      res.write(sseEvent('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } }))
      res.write(sseEvent('message_stop', {}))
      res.end()
      return
    }
    if (req.url.includes('count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ input_tokens: 10 }))
      return
    }
    res.writeHead(404).end('{}')
  })
})
await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
const port = server.address().port
line(`  ✓ local Anthropic-Messages server up on http://127.0.0.1:${port} (LM Studio stand-in)`)

// 2. Register it — plain http, NO key. The exact validate() path the dashboard RPC hits.
const add = P.addProvider({ name: 'Local qwen3', baseUrl: `http://127.0.0.1:${port}`, model: 'qwen3-coder-local' })
assert.ok(add.ok, `addProvider accepted the keyless loopback provider: ${add.error || 'ok'}`)
line('  ✓ addProvider accepted plain-http keyless loopback provider')

// 3. Lane env — what bridge.mjs spreads into the child.
const env = P.resolveProviderEnv(add.id)
assert.equal(env.ANTHROPIC_BASE_URL, `http://127.0.0.1:${port}`)
assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'thinkpool-local')
line(`  ✓ resolveProviderEnv → ${env.ANTHROPIC_BASE_URL} (placeholder token)`)

// 4. A REAL SDK turn against it.
const guard = setTimeout(() => { line('  ✗ TIMEOUT — SDK turn never completed'); process.exit(2) }, 90_000)
const { query } = await import('@anthropic-ai/claude-agent-sdk')
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-localllm-cwd-'))
let assistantText = '', gotResult = false
const q = query({
  prompt: 'Say hello.',
  options: {
    cwd,
    model: 'qwen3-coder-local',
    maxTurns: 1,
    permissionMode: 'default',
    env: { ...process.env, ...env },
  },
})
for await (const ev of q) {
  if (ev.type === 'assistant') {
    for (const b of ev.message?.content || []) if (b.type === 'text') assistantText += b.text
  }
  if (ev.type === 'result') { gotResult = true; break }
}
clearTimeout(guard)
server.close()

assert.ok(sawMessages > 0, 'the SDK actually called the local /v1/messages endpoint')
assert.ok(String(lastAuth || '').includes('thinkpool-local'), `placeholder token reached the local server (got: ${lastAuth})`)
assert.ok(assistantText.includes(MARKER), `assistant text carries the local model's marker (got: ${JSON.stringify(assistantText)})`)
assert.ok(gotResult, 'SDK turn completed with a result event')
line(`  ✓ REAL SDK turn completed against the local server (${sawMessages} calls to /v1/messages)`)
line(`  ✓ assistant text = "${assistantText}"`)
line('\n  ✅ LIVE PASS — keyless loopback provider drives a real agent turn end-to-end.')
process.exit(0)
