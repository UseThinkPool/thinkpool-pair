// Bridge-owned semantic capabilities. Native runtimes keep their own tool
// transport; this module only admits the stable room-facing meaning.

const RUNTIMES = Object.freeze(['claude', 'codex', 'hermes', 'opencode', 'antigravity'])
// Antigravity receives thinkpool's room tools over ACP MCP (http) like Hermes,
// but is not a Flow runtime.
const SUPPORT = Object.freeze({ claude: 'native', codex: 'native', hermes: 'native', antigravity: 'native' })
const OPENCODE_PERMISSION_SUPPORT = Object.freeze({ ...SUPPORT, opencode: 'native' })
const OPENCODE_RESUME_SUPPORT = Object.freeze({ ...SUPPORT, opencode: 'native' })
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,159}$/
const HOST_PATH = /(?:\/home\/|\/users\/|\/private\/|\/tmp\/|[a-z]:\\|\\\\|(?:^|[\\/])\.\.(?:[\\/]|$))/i
const SECRET_KEY = /(secret|token|password|authorization|api.?key|private.?key)/i
const SECRET_VALUE = /(?:sk-[a-z0-9_-]{8,}|gsk_[a-z0-9_-]{8,}|AIza[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|xox[baprs]-[a-z0-9-]{10,}|AKIA[0-9A-Z]{16}|sbp_[a-z0-9]{20,}|eyJ[a-z0-9_-]{16,}\.[a-z0-9_-]{16,}\.[a-z0-9_-]{8,}|bearer\s+[a-z0-9._-]{8,})/i
const PROHIBITED_PROSE = /(?:raw transcript|tool args?|chain[ -]of[ -]thought|hidden reasoning|system prompt|environment dump|provider key|BEGIN (?:RSA |OPENSSH )?PRIVATE KEY)/i

const schema = (required = [], properties = {}) => Object.freeze({
  type: 'object', additionalProperties: false, required: Object.freeze(required), properties: Object.freeze(properties),
})
const text = (maxLength = 500) => Object.freeze({ type: 'string', minLength: 1, maxLength })
const optionalText = (maxLength = 500) => Object.freeze({ type: 'string', maxLength })
const bool = Object.freeze({ type: 'boolean' })
const integer = (minimum, maximum) => Object.freeze({ type: 'integer', minimum, maximum })
const option = schema(['label', 'description'], { label: text(80), description: text(240) })
const question = schema(['id', 'header', 'question', 'options'], {
  id: Object.freeze({ type: 'string', minLength: 1, maxLength: 80, pattern: '^[A-Za-z0-9][A-Za-z0-9_-]*$' }),
  header: text(12), question: text(500), options: Object.freeze({ type: 'array', minItems: 2, maxItems: 3, items: option }), multiSelect: bool,
})

export const RUNTIME_CAPABILITY_VERSION = 1
export const RUNTIME_CAPABILITIES = Object.freeze([
  Object.freeze({ id: 'request_user_input', version: 1, runtimeSupport: SUPPORT, inputSchema: schema(['questions'], { questions: Object.freeze({ type: 'array', minItems: 1, maxItems: 3, items: question }), autoResolutionMs: integer(60_000, 240_000) }), output: 'accepted | deferred | rejected | failed', authority: 'pair-control', persistence: 'durable-safe-ref', continuation: 'resumable', secretFreeRoomPayload: true }),
  Object.freeze({ id: 'request_permission', version: 1, runtimeSupport: OPENCODE_PERMISSION_SUPPORT, inputSchema: schema(['action'], { action: text(160), reason: optionalText(280) }), output: 'accepted | deferred | rejected | failed', authority: 'pair-control', persistence: 'durable-safe-ref', continuation: 'resumable', secretFreeRoomPayload: true }),
  Object.freeze({ id: 'terminal_interrupt', version: 1, runtimeSupport: OPENCODE_PERMISSION_SUPPORT, inputSchema: schema([], { reason: optionalText(280) }), output: 'accepted | rejected | failed', authority: 'bridge', persistence: 'ephemeral', continuation: 'none', secretFreeRoomPayload: true }),
  Object.freeze({ id: 'lane_continuation', version: 1, runtimeSupport: OPENCODE_RESUME_SUPPORT, inputSchema: schema(['state'], { state: Object.freeze({ type: 'string', enum: Object.freeze(['waiting_for_human', 'resumable', 'canceled', 'terminal']) }), resumeKind: Object.freeze({ type: 'string', enum: Object.freeze(['human_response', 'approval', 'redispatch', 'reconnect']) }) }), output: 'accepted | deferred | rejected | failed', authority: 'bridge', persistence: 'durable-safe-ref', continuation: 'resumable', secretFreeRoomPayload: true }),
])

const CAPABILITIES = new Map(RUNTIME_CAPABILITIES.map((capability) => [capability.id, capability]))
export const runtimeCapability = (id) => CAPABILITIES.get(id) || null
export const runtimeSupportsCapability = (runtime, capabilityId) => RUNTIMES.includes(runtime) && runtimeCapability(capabilityId)?.runtimeSupport?.[runtime] === 'native'

const jsonBytes = (value) => {
  try { return new TextEncoder().encode(JSON.stringify(value)).length } catch { return Infinity }
}

// This deliberately mirrors the pair-control redaction boundary without pulling
// browser source into the published bridge package.
export function isSecretFreeRoomPayload (value, maxBytes = 8192) {
  if (value == null || jsonBytes(value) > maxBytes) return false
  const visit = (node) => {
    if (typeof node === 'string') return node.length <= 2048 && !HOST_PATH.test(node) && !SECRET_VALUE.test(node) && !PROHIBITED_PROSE.test(node)
    if (node == null || typeof node === 'number' || typeof node === 'boolean') return true
    if (Array.isArray(node)) return node.length <= 64 && node.every(visit)
    if (typeof node !== 'object') return false
    return Object.entries(node).every(([key, child]) => !SECRET_KEY.test(key) && visit(child))
  }
  return visit(value)
}

function validValue (value, definition) {
  if (!definition) return true
  if (definition.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    if (definition.additionalProperties === false && Object.keys(value).some((key) => !Object.hasOwn(definition.properties || {}, key))) return false
    if ((definition.required || []).some((key) => !Object.hasOwn(value, key))) return false
    return Object.entries(definition.properties || {}).every(([key, child]) => !Object.hasOwn(value, key) || validValue(value[key], child))
  }
  if (definition.type === 'array') return Array.isArray(value) && value.length >= (definition.minItems || 0) && value.length <= (definition.maxItems ?? Infinity) && (!definition.items || value.every((item) => validValue(item, definition.items)))
  if (definition.type === 'string') return typeof value === 'string' && value.length >= (definition.minLength || 0) && value.length <= (definition.maxLength ?? Infinity) && (!definition.enum || definition.enum.includes(value)) && (!definition.pattern || new RegExp(definition.pattern).test(value))
  if (definition.type === 'integer') return Number.isSafeInteger(value) && value >= (definition.minimum ?? -Infinity) && value <= (definition.maximum ?? Infinity)
  if (definition.type === 'boolean') return typeof value === 'boolean'
  return false
}

export function validateRuntimeCapabilityInput (capabilityId, input) {
  const capability = runtimeCapability(capabilityId)
  return !!capability && validValue(input, capability.inputSchema)
}

export function admitRuntimeCapability ({ runtime, capabilityId, input = {}, roomPayload = null } = {}) {
  const capability = runtimeCapability(capabilityId)
  if (!capability) return Object.freeze({ ok: false, code: 'unregistered_capability' })
  if (!RUNTIMES.includes(runtime) || capability.runtimeSupport[runtime] !== 'native') return Object.freeze({ ok: false, code: 'runtime_capability_mismatch' })
  if (!validateRuntimeCapabilityInput(capabilityId, input)) return Object.freeze({ ok: false, code: 'invalid_capability_input' })
  if (capability.secretFreeRoomPayload && roomPayload != null && !isSecretFreeRoomPayload(roomPayload)) return Object.freeze({ ok: false, code: 'unsafe_room_payload' })
  return Object.freeze({ ok: true, code: 'admitted', capability })
}

export function assertRuntimeCapability (request) {
  const admitted = admitRuntimeCapability(request)
  if (!admitted.ok) throw new TypeError(`Runtime capability rejected: ${admitted.code}`)
  return admitted.capability
}
