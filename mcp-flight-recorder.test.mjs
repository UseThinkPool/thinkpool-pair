import test from 'node:test'
import assert from 'node:assert/strict'
import { formatMcpFlight, normalizeMcpFlight, recordMcpFlightEvent } from './mcp-flight-recorder.mjs'

test('records MCP lifecycle and size-only token estimates without retaining arguments or result content', () => {
  const secret = 'sk-live-should-never-appear'
  const hostPath = '/home/conrad/private/project/.env'
  let flight = recordMcpFlightEvent([], {
    kind: 'assistant',
    blocks: [{ type: 'tool_use', id: 'call-1', name: 'mcp__thinkpool__read_terminal', input: { terminal: 'abc', token: secret, path: hostPath } }],
  }, { now: 100 })
  flight = recordMcpFlightEvent(flight, {
    kind: 'tool_result', toolUseId: 'call-1', isError: false, durationMs: 42,
    content: [{ type: 'text', text: `secret=${secret} path=${hostPath}` }],
  }, { now: 142 })
  assert.deepEqual(flight, [{
    toolUseId: 'call-1',
    tool: 'mcp__thinkpool__read_terminal',
    startedAt: 100,
    finishedAt: 142,
    durationMs: 42,
    outcome: 'ok',
    argumentCount: 3,
    inputBytes: 99,
    outputBytes: 100,
    estimatedInputTokens: 25,
    estimatedOutputTokens: 25,
  }])
  const rendered = formatMcpFlight(flight)
  assert.doesNotMatch(JSON.stringify(flight) + rendered, /sk-live|\/home\/conrad|private/i)
  assert.match(rendered, /read_terminal/)
  assert.match(rendered, /args omitted \(3\)/)
  assert.match(rendered, /~25→25 tok/)
})

test('keeps failures and bounds the rolling trace', () => {
  let flight = []
  for (let i = 0; i < 4; i++) {
    flight = recordMcpFlightEvent(flight, { kind: 'assistant', blocks: [{ type: 'tool_use', id: `call-${i}`, name: 'mcp__server__tool', input: {} }] }, { now: i, max: 3 })
  }
  flight = recordMcpFlightEvent(flight, { kind: 'tool_result', toolUseId: 'call-3', isError: true }, { now: 20, max: 3 })
  assert.deepEqual(flight.map((item) => item.toolUseId), ['call-1', 'call-2', 'call-3'])
  assert.equal(flight.at(-1).outcome, 'error')
  assert.equal(flight.at(-1).durationMs, 17)
})

test('normalization rejects unsafe or malformed restored rows', () => {
  assert.deepEqual(normalizeMcpFlight([{ toolUseId: 'x', tool: '', startedAt: 1 }, { toolUseId: 'ok', tool: 'mcp__x__y', startedAt: 2, outcome: 'ok', argumentCount: 2 }]), [
    {
      toolUseId: 'ok',
      tool: 'mcp__x__y',
      startedAt: 2,
      finishedAt: null,
      durationMs: null,
      outcome: 'ok',
      argumentCount: 2,
      inputBytes: 0,
      outputBytes: 0,
      estimatedInputTokens: 0,
      estimatedOutputTokens: 0,
    },
  ])
})
