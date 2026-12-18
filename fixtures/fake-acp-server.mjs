import readline from 'node:readline'
import fs from 'node:fs'

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
const sessions = new Set(['fake-resume'])
let pendingPrompt = null

process.stderr.write('fake-acp diagnostic channel\n')

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  let message
  try { message = JSON.parse(line) } catch { return }
  const { id, method, params = {} } = message
  if (process.env.FAKE_ACP_MALFORMED === '1' && method === 'initialize') {
    process.stdout.write('not-json\n')
    return
  }
  if (process.env.FAKE_ACP_INVALID_RPC === '1' && method === 'initialize') {
    process.stdout.write('{}\n')
    return
  }
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1, agentInfo: { name: 'fake-acp', version: '1.0.0' }, agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { close: {}, resume: {} } } } })
    return
  }
  if (method === 'session/new') {
    const sessionId = `fake-${sessions.size}`
    sessions.add(sessionId)
    send({ id, result: { sessionId, models: { currentModelId: 'fake:model', availableModels: [{ modelId: 'fake:model', name: 'Fake Model' }] }, modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'accept_edits', name: 'Accept Edits' }] }, _meta: { cwd: params.cwd, mcpServers: params.mcpServers } } })
    return
  }
  if (method === 'session/load') {
    if (!sessions.has(params.sessionId)) { send({ id, result: null }); return }
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed' } } } })
    send({ id, result: { models: { currentModelId: 'fake:model', availableModels: [{ modelId: 'fake:model', name: 'Fake Model' }] }, modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } } })
    return
  }
  if (method === 'session/resume') {
    if (!sessions.has(params.sessionId) && !((process.env.FAKE_ACP_CANCEL_ERROR === '1' || process.env.FAKE_ACP_RESUME_ANY === '1') && /^fake-/.test(params.sessionId))) { send({ id, error: { code: -32000, message: 'session not found' } }); return }
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed' } } } })
    send({ id, result: { models: { currentModelId: 'fake:model', availableModels: [{ modelId: 'fake:model', name: 'Fake Model' }] }, modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } } })
    return
  }
  if (method === 'session/prompt') {
    const text = (params.prompt || []).find((block) => block.type === 'text')?.text || ''
    if (text.includes('crash')) { process.exit(23) }
    if (text.startsWith('/steer ')) {
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'steered' } } } })
      send({ id, result: { stopReason: 'end_turn' } })
      return
    }
    if (text.includes('wait')) {
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'wait-tool', title: 'Run sleep', kind: 'execute', status: 'in_progress', rawInput: { command: 'sleep 30' } } } })
      pendingPrompt = { id, sessionId: params.sessionId }
      return
    }
    const finish = () => {
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } } } })
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello ' } } } })
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world' } } } })
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Run echo', kind: 'execute', status: 'pending', rawInput: { command: 'echo ok' } } } })
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed', rawOutput: 'ok' } } })
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'usage_update', used: 100, size: 1000 } } })
      send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } } })
    }
    if (text.includes('permission')) {
      send({ id: 900, method: 'session/request_permission', params: { sessionId: params.sessionId, toolCall: { toolCallId: 'perm-tool', title: 'Run command', kind: 'execute', rawInput: { command: 'echo gated' } }, options: [{ optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }] } })
      pendingPrompt = { permissionResponseId: 900, finish, sessionId: params.sessionId }
    } else finish()
    return
  }
  if (id === 900 && pendingPrompt?.permissionResponseId === 900) {
    if (message.result?.outcome?.outcome === 'cancelled') {
      send({ method: 'session/update', params: { sessionId: pendingPrompt.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'permission-denied' } } } })
    }
    const finish = pendingPrompt.finish
    pendingPrompt = null
    finish()
    return
  }
  if (method === 'session/cancel' && pendingPrompt?.id != null) {
    if (process.env.FAKE_ACP_CANCEL_ERROR === '1') send({ id: pendingPrompt.id, error: { code: -32603, message: 'Internal error', data: { details: "'NoneType' object has no attribute 'startswith'" } } })
    else send({ id: pendingPrompt.id, result: { stopReason: 'cancelled' } })
    pendingPrompt = null
    return
  }
  if (method === 'session/set_model' || method === 'session/set_mode' || method === 'session/set_config_option' || method === 'session/close') {
    if (method === 'session/close' && process.env.FAKE_ACP_CLOSE_FILE) fs.writeFileSync(process.env.FAKE_ACP_CLOSE_FILE, 'closed')
    send({ id, result: {} })
    return
  }
})
