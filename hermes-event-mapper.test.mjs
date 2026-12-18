import test from 'node:test'
import assert from 'node:assert/strict'
import { HermesEventMapper, hermesToolFor } from './hermes-event-mapper.mjs'

test('Hermes mapper covers messages, thoughts, tools, usage, modes, commands, plans and results', () => {
  const events = []
  const mapper = new HermesEventMapper({ onEvent: (event) => events.push(event), sessionId: 's1', model: 'nous:model' })
  mapper.startSession({ sessionId: 's1', models: { currentModelId: 'nous:model', availableModels: [{ modelId: 'nous:model', name: 'Model' }] } })
  for (const update of [
    { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'why' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hel' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'lo' } },
    { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run pwd', kind: 'execute', rawInput: { command: 'pwd' } },
    { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', rawOutput: '/tmp' },
    { sessionUpdate: 'usage_update', used: 25, size: 100 },
    { sessionUpdate: 'current_mode_update', currentModeId: 'accept_edits' },
    { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact', description: 'Compress context' }, { name: 'queue', description: 'Run next', input: { hint: 'prompt to run next' } }] },
    { sessionUpdate: 'plan', entries: [{ content: 'Do it', status: 'pending' }] },
  ]) mapper.push({ sessionId: 's1', update })
  mapper.finishTurn({ stopReason: 'end_turn', usage: { inputTokens: 3, outputTokens: 2, thoughtTokens: 1 } })
  assert.ok(events.some((event) => event.kind === 'assistant_stream' && event.text === 'hello'))
  assert.ok(events.some((event) => event.kind === 'assistant' && event.blocks.some((block) => block.type === 'thinking' && block.reasoningKind === 'thought')))
  assert.ok(events.some((event) => event.kind === 'assistant' && event.blocks.some((block) => block.type === 'tool_use' && block.name === 'Bash')))
  assert.ok(events.some((event) => event.kind === 'tool_result' && event.content[0].text === '/tmp'))
  assert.deepEqual(events.find((event) => event.kind === 'usage').ctx, { used: 25, max: 100, pct: 25, over: false, model: 'nous:model' })
  assert.deepEqual(events.find((event) => event.kind === 'system' && event.commands?.length)?.commands, [
    { name: '/compact', description: 'Compress context' },
    { name: '/queue', description: 'Run next', inputHint: 'prompt to run next' },
  ])
  assert.equal(events.at(-1).kind, 'result')
  assert.equal(events.at(-1).usage.output_tokens, 3)
})

test('Hermes compact milestones require the native success response and parse its before/after values', () => {
  const mapper = new HermesEventMapper({ sessionId: 's1' })
  mapper.push({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Context compressed: 12 -> 3 messages\n~9,876 -> ~321 tokens' } } })
  assert.deepEqual(mapper.compactOutcome(), { preMessages: 12, postMessages: 3, preTokens: 9876, postTokens: 321 })
  mapper.finishTurn()
  mapper.push({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Nothing to compress — conversation is empty.' } } })
  assert.equal(mapper.compactOutcome(), null)
  mapper.finishTurn()
  mapper.push({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Compression failed: provider unavailable' } } })
  assert.equal(mapper.compactOutcome(), null)
})
test('Hermes tool mapping is conservative and stable', () => {
  assert.equal(hermesToolFor({ kind: 'read', title: 'Read file', locations: [{ path: '/tmp/a' }] }).name, 'Read')
  assert.equal(hermesToolFor({ kind: 'edit', title: 'Write file', locations: [{ path: '/tmp/a' }] }).name, 'Write')
  assert.equal(hermesToolFor({ kind: 'search', title: 'Search' }).name, 'Grep')
  assert.equal(hermesToolFor({ title: 'Unknown' }).name, 'Unknown')
})

test('Hermes mapper preserves ACP diff content for Edit cards', () => {
  const events = []
  const mapper = new HermesEventMapper({ onEvent: (event) => events.push(event), sessionId: 's1' })
  mapper.push({ sessionId: 's1', update: {
    sessionUpdate: 'tool_call', toolCallId: 'edit-1', title: 'Patch file', kind: 'edit',
    locations: [{ path: 'src/a.js' }],
    content: [{ type: 'diff', path: 'src/a.js', oldText: 'const a = 1', newText: 'const a = 2' }],
  } })
  mapper.push({ sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'edit-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'patched' } }] } })
  const use = events.find((event) => event.kind === 'assistant').blocks[0]
  const result = events.find((event) => event.kind === 'tool_result')
  assert.deepEqual(use.input, { file_path: 'src/a.js', path: 'src/a.js', old_string: 'const a = 1', new_string: 'const a = 2' })
  assert.equal(result.toolInput.old_string, 'const a = 1')
  assert.equal(result.toolInput.new_string, 'const a = 2')
  const write = hermesToolFor({
    title: 'Write file', kind: 'edit', locations: [{ path: 'src/b.js' }],
    content: [{ type: 'diff', path: 'src/b.js', oldText: 'before', newText: 'after' }],
  })
  assert.equal(write.name, 'Write')
  assert.equal(write.input.old_string, 'before')
  assert.equal(write.input.new_string, 'after')
})

test('Hermes closes every unresolved tool honestly before the turn result', () => {
  const events = []
  const mapper = new HermesEventMapper({ onEvent: (event) => events.push(event), sessionId: 's1' })
  mapper.push({ sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: 'grep-done', title: 'Search', kind: 'search', rawInput: { pattern: 'done' } } })
  mapper.push({ sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: 'grep-missing', title: 'Search', kind: 'search', rawInput: { pattern: 'missing' } } })
  mapper.push({ sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'grep-done', status: 'completed', rawOutput: 'one match' } })
  mapper.finishTurn({ stopReason: 'end_turn' })

  const results = events.filter((event) => event.kind === 'tool_result')
  assert.equal(results.length, 2)
  assert.equal(results.find((event) => event.toolUseId === 'grep-done').missing, undefined)
  const missing = results.find((event) => event.toolUseId === 'grep-missing')
  assert.equal(missing.missing, true)
  assert.match(missing.content[0].text, /without reporting/i)
  assert.deepEqual(missing.toolInput, { pattern: 'missing' })
  assert.ok(events.indexOf(missing) < events.findIndex((event) => event.kind === 'result'))
})

test('Hermes mapper settles prose at tool boundaries and keeps full resultText', () => {
  const events = []
  const mapper = new HermesEventMapper({ onEvent: (event) => events.push(event), sessionId: 's1' })
  mapper.push({ sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'before tool' } } })
  mapper.push({ sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run pwd', kind: 'execute', rawInput: { command: 'pwd' } } })
  mapper.push({ sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', rawOutput: '/tmp' } })
  mapper.push({ sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after tool' } } })
  mapper.finishTurn({ stopReason: 'end_turn' })

  const settled = events.filter((event) => event.kind === 'assistant' && event.blocks.some((block) => block.type === 'text'))
  const toolUse = events.findIndex((event) => event.kind === 'assistant' && event.blocks.some((block) => block.type === 'tool_use' && block.name === 'Bash'))
  assert.equal(settled.length, 2, 'each prose segment settles as its own assistant event')
  assert.equal(settled[0].blocks.find((block) => block.type === 'text').text, 'before tool')
  assert.equal(settled[1].blocks.find((block) => block.type === 'text').text, 'after tool')
  assert.ok(events.indexOf(settled[0]) < toolUse && toolUse < events.indexOf(settled[1]), 'tool keeps its chronological slot between prose segments')
  const result = events.find((event) => event.kind === 'result')
  assert.equal(result.resultText, 'before tool\nafter tool', 'resultText carries the whole turn even after mid-turn flushes')
})

test('Hermes segment stream cids stay unique across flushed segments in one turn', () => {
  const events = []
  const mapper = new HermesEventMapper({ onEvent: (event) => events.push(event), sessionId: 's1' })
  for (let i = 0; i < 2; i++) {
    mapper.push({ sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `seg ${i} ` } } })
    mapper.push({ sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: `t${i}`, title: 'Run pwd', kind: 'execute', rawInput: { command: 'pwd' } } })
    mapper.push({ sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: `t${i}`, status: 'completed', rawOutput: 'x' } })
  }
  const streams = events.filter((event) => event.kind === 'assistant_stream')
  assert.equal(streams.length, 2)
  assert.notEqual(streams[0].cid, streams[1].cid, 'same-millisecond segments must not share a cid')
})

test('Hermes thought start emits exactly one bounded active-status edge', () => {
  const events = []
  const mapper = new HermesEventMapper({ onEvent: (event) => events.push(event), sessionId: 's1' })
  mapper.push({ sessionId: 's1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'th' } } })
  mapper.push({ sessionId: 's1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'inking' } } })
  mapper.push({ sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'prose' } } })
  const statuses = events.filter((event) => event.kind === 'active-status')
  assert.equal(statuses.length, 1)
  assert.match(statuses[0].message, /model call active/i)
})

test('Hermes plan event settles pending prose before the TodoWrite block', () => {
  const events = []
  const mapper = new HermesEventMapper({ onEvent: (event) => events.push(event), sessionId: 's1' })
  mapper.push({ sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'planning now' } } })
  mapper.push({ sessionId: 's1', update: { sessionUpdate: 'plan', entries: [{ content: 'Do it', status: 'pending' }] } })
  mapper.finishTurn({ stopReason: 'end_turn' })
  const textIdx = events.findIndex((event) => event.kind === 'assistant' && event.blocks.some((block) => block.type === 'text'))
  const planIdx = events.findIndex((event) => event.kind === 'assistant' && event.blocks.some((block) => block.name === 'TodoWrite'))
  assert.ok(textIdx !== -1 && planIdx !== -1 && textIdx < planIdx)
  assert.equal(events.find((event) => event.kind === 'result').resultText, 'planning now')
})
