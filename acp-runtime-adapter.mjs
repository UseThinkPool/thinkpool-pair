import { AcpClient } from './acp-client.mjs'
import { RUNTIME_ADAPTER_VERSION, validateRuntimeAdapter } from './runtime-adapter.mjs'

export function createAcpRuntimeAdapter({ runtime, command, args = ['acp'], capabilities = {} } = {}) {
  return Object.freeze({
    version: RUNTIME_ADAPTER_VERSION,
    runtime,
    protocol: 'acp',
    subprocess: Object.freeze({ command, args: Object.freeze([...args]), stdio: 'json-rpc-ndjson' }),
    lifecycle: Object.freeze(['start', 'new_session', 'resume', 'prompt', 'cancel', 'close', 'crash']),
    capabilities: Object.freeze({ streaming: true, permission_request: false, cancellation: true, resume: false, new_session: true, model_catalog: false, mode_catalog: false, images: false, ...capabilities }),
  })
}

export function startAcpAdapterClient(adapter, options = {}) {
  const checked = validateRuntimeAdapter(adapter)
  if (!checked.ok || adapter.protocol !== 'acp') throw new Error(`ACP adapter rejected: ${checked.code || 'unsupported_protocol'}`)
  return new AcpClient({ command: adapter.subprocess.command, args: adapter.subprocess.args, ...options })
}
