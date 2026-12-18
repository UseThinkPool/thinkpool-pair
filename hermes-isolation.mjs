import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { startHermesSession } from './hermes-session.mjs'
import { withMcpSessionFactory } from './codex-mcp-http.mjs'

const waitFor = (predicate, timeoutMs = 25_000) => new Promise((resolve, reject) => {
  const started = Date.now()
  const timer = setInterval(() => {
    if (predicate()) { clearInterval(timer); resolve() }
    else if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(new Error('Hermes MCP isolation probe timed out')) }
  }, 50)
})

export function assertHermesIsolation(outputs, markers) {
  if (!Array.isArray(outputs) || outputs.length !== 2 || !Array.isArray(markers) || markers.length !== 2) {
    throw new TypeError('Hermes MCP isolation requires exactly two session outputs and markers')
  }
  for (let i = 0; i < 2; i++) {
    if (!outputs[i].includes(`mcp__thinkpool__${markers[i]}`)) throw new Error(`Hermes lane ${i + 1} did not advertise its own MCP marker`)
    if (outputs[i].includes(`mcp__thinkpool__${markers[1 - i]}`)) throw new Error(`Hermes lane ${i + 1} advertised the other lane's MCP marker`)
  }
  return true
}

export async function verifyHermesMcpIsolation({ rounds = 2, sessionFactory = startHermesSession } = {}) {
  const evidence = []
  for (let round = 0; round < rounds; round++) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-hermes-mcp-isolation-'))
    const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
    const markers = [`lane_alpha_${suffix}`, `lane_beta_${suffix}`]
    const events = [[], []]
    const sessions = []
    try {
      for (let i = 0; i < 2; i++) {
        const cwd = path.join(root, i === 0 ? 'alpha' : 'beta')
        fs.mkdirSync(cwd)
        const createMarkerServer = () => createSdkMcpServer({
          name: 'thinkpool', version: '1.0.0',
          tools: [tool(markers[i], 'Synthetic thinkpool lane-isolation marker.', {}, async () => ({ content: [{ type: 'text', text: markers[i] }] }))],
        })
        const sdkServer = withMcpSessionFactory(createMarkerServer)
        sessions.push(sessionFactory({ cwd, lazy: true, mcpServers: { thinkpool: sdkServer }, onEvent: (event) => events[i].push(event) }))
      }
      sessions.forEach((session) => session.sendTurn('/tools'))
      await waitFor(() => events.every((list) => list.some((event) => event.kind === 'result') || list.some((event) => event.kind === 'error')))
      const errors = events.flatMap((list) => list.filter((event) => event.kind === 'error'))
      if (errors.length) throw new Error(`Hermes MCP isolation probe failed: ${errors.map((event) => event.message).join('; ')}`)
      const outputs = events.map((list) => list.filter((event) => event.kind === 'assistant_stream').map((event) => event.text).join(''))
      assertHermesIsolation(outputs, markers)
      evidence.push({ round: round + 1, markers, sessionIds: sessions.map((session) => session.sessionId) })
    } finally {
      sessions.forEach((session) => session.end())
      await new Promise((resolve) => setTimeout(resolve, 250))
      fs.rmSync(root, { recursive: true, force: true })
    }
  }
  return evidence
}
