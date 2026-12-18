import test from 'node:test'
import assert from 'node:assert/strict'
import {
  formatCloudAgentTranscript,
  formatCloudTerminalRoster,
  readCloudSessionTranscript,
} from './cloud-session-transcript.mjs'

const NOW = Date.parse('2026-07-29T12:00:00.000Z')
const AGENT_ID = '11111111-1111-4111-8111-111111111111'
const SHELL_ID = '22222222-2222-4222-8222-222222222222'

const terminals = [
  { id: AGENT_ID, name: 'Fix bug', agent: 'codex', kind: 'structured', last_active_at: '2026-07-29T11:55:00.000Z', sort_order: 0 },
  { id: SHELL_ID, name: 'Logs', agent: 'zsh', kind: 'pty', last_active_at: '2026-07-29T11:00:00.000Z', sort_order: 1 },
]

const makeBuilder = (result) => {
  const builder = {
    select: () => builder,
    eq: () => builder,
    order: () => builder,
    limit: () => builder,
    maybeSingle: () => Promise.resolve(result),
    then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
  }
  return builder
}

const makeClient = (results) => {
  const calls = []
  return {
    calls,
    from(table) {
      calls.push(table)
      const queue = results[table] || []
      const result = queue.shift() || { data: [], error: null }
      return makeBuilder(result)
    },
  }
}

test('offline cloud roster exposes stable refs and makes snapshot staleness explicit', () => {
  const text = formatCloudTerminalRoster({ room: 'IKFKQGMA', terminals, now: NOW })
  assert.match(text, /Cloud fallback for room IKFKQGMA · partner bridge offline/)
  assert.match(text, /11111111 · "Fix bug" · agent · codex/)
  assert.match(text, /snapshots may lag the host-local event log/)
})

test('structured snapshots render bounded readable work and suppress tool arguments/results', () => {
  const terminal = {
    id: AGENT_ID,
    ref: '11111111',
    name: 'Fix bug',
    kind: 'agent',
    cmd: 'codex',
  }
  const events = [
    { kind: 'you', by: 'Conrad', text: 'fix paired transcript recovery' },
    { kind: 'assistant', blocks: [{ type: 'text', text: 'Tracing the cloud snapshot.' }, { type: 'tool_use', name: 'exec', input: { token: 'SECRET' } }] },
    { kind: 'tool_result', content: 'SECRET RESULT' },
    { kind: 'assistant', blocks: [{ type: 'text', text: 'Implemented the fallback.' }] },
  ]
  const text = formatCloudAgentTranscript({
    room: 'IKFKQGMA',
    terminal,
    snapshot: { payload: { __txsnap: true, term: AGENT_ID, ts: NOW - 1_000, events } },
    lines: 2,
    now: NOW,
  })
  assert.match(text, /Tracing the cloud snapshot\. → exec/)
  assert.match(text, /Implemented the fallback\./)
  assert.doesNotMatch(text, /SECRET/)
  assert.doesNotMatch(text, /fix paired transcript recovery/)
})

test('reader uses the RLS client for an agent point snapshot after resolving the durable roster', async () => {
  const client = makeClient({
    code_terminals: [{ data: terminals, error: null }],
    code_messages: [{
      data: {
        payload: {
          __txsnap: true,
          term: AGENT_ID,
          ts: NOW,
          events: [{ kind: 'assistant', blocks: [{ type: 'text', text: 'Recovered.' }] }],
        },
        created_at: '2026-07-29T12:00:00.000Z',
      },
      error: null,
    }],
  })
  const text = await readCloudSessionTranscript({
    sb: client,
    targetRoom: 'ikfkqgma',
    terminal: 'Fix bug',
    now: NOW,
  })
  assert.deepEqual(client.calls, ['code_terminals', 'code_messages'])
  assert.match(text, /Recovered\./)
})

test('live shell fallback reads current durable lines and does not touch the archive', async () => {
  const client = makeClient({
    code_terminals: [{ data: terminals, error: null }],
    code_terminal_lines: [{ data: [{ seq: 8, line: 'PASS' }, { seq: 7, line: 'npm test' }], error: null }],
  })
  const text = await readCloudSessionTranscript({
    sb: client,
    targetRoom: 'IKFKQGMA',
    terminal: SHELL_ID.slice(0, 8),
    now: NOW,
  })
  assert.deepEqual(client.calls, ['code_terminals', 'code_terminal_lines'])
  assert.match(text, /npm test\nPASS/)
})

test('shell fallback reads the archive only when current durable lines are empty', async () => {
  const client = makeClient({
    code_terminals: [{ data: terminals, error: null }],
    code_terminal_lines: [{ data: [], error: null }],
    code_terminal_lines_archive: [{ data: [{ seq: 3, line: 'old output' }], error: null }],
  })
  const text = await readCloudSessionTranscript({
    sb: client,
    targetRoom: 'IKFKQGMA',
    terminal: 'Logs',
    now: NOW,
  })
  assert.deepEqual(client.calls, ['code_terminals', 'code_terminal_lines', 'code_terminal_lines_archive'])
  assert.match(text, /archived scrollback/)
  assert.match(text, /old output/)
})

test('query failures fail closed instead of being rendered as an empty transcript', async () => {
  const client = makeClient({
    code_terminals: [{ data: null, error: { message: 'RLS denied' } }],
  })
  await assert.rejects(
    readCloudSessionTranscript({ sb: client, targetRoom: 'IKFKQGMA' }),
    /durable terminal roster: RLS denied/,
  )
})
