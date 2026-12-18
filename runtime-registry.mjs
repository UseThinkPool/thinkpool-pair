import path from 'node:path'
import { runtimeCapability, runtimeSupportsCapability } from './runtime-contract.mjs'

export { normalizeStructuredEffort, reasoningEffortsForLane } from './reasoning-effort.mjs'

const RUNTIMES = Object.freeze({
  claude: Object.freeze({
    id: 'claude', command: 'claude', label: 'Claude Code', protocol: 'agent-sdk',
    structured: true, flow: true, canSteer: true, images: true, nativeModelCatalog: false, effortControl: true, serviceTierControl: true, defaultMode: 'bypassPermissions',
    modes: Object.freeze(['default', 'acceptEdits', 'plan', 'bypassPermissions']),
  }),
  codex: Object.freeze({
    id: 'codex', command: 'codex', label: 'Codex', protocol: 'codex-app-server',
    structured: true, flow: true, canSteer: true, images: true, nativeModelCatalog: true, effortControl: true, serviceTierControl: true, defaultMode: 'bypassPermissions',
    modes: Object.freeze(['default', 'acceptEdits', 'plan', 'bypassPermissions', 'review']),
  }),
  hermes: Object.freeze({
    id: 'hermes', command: 'thinkpool', label: 'Hermes Agent', protocol: 'acp',
    structured: true, flow: true, canSteer: true, images: true, nativeModelCatalog: true, catalogRequiresSession: true, effortControl: true, defaultMode: 'default',
    modes: Object.freeze(['default', 'acceptEdits', 'plan', 'bypassPermissions']),
    beta: true,
  }),
  antigravity: Object.freeze({
    id: 'antigravity', command: 'agy', label: 'Antigravity', protocol: 'acp',
    // Gemini models via Google Antigravity's ACP server. Ordinary lanes only:
    // no Flow, review or plan slices until those structural roles are proven.
    structured: true, flow: false, canSteer: false, images: true, nativeModelCatalog: true, catalogRequiresSession: true, effortControl: false, defaultMode: 'default',
    modes: Object.freeze(['default', 'acceptEdits', 'plan', 'bypassPermissions']),
    ordinaryOnly: true,
    beta: true,
  }),
  opencode: Object.freeze({
    id: 'opencode', command: 'opencode', label: 'OpenCode', protocol: 'acp',
    structured: true, flow: false, canSteer: false, images: true, nativeModelCatalog: false, catalogRequiresSession: false, effortControl: false, defaultMode: 'default',
    // ACP currently proves only its own published modes.  Do not translate
    // bridge permission labels into OpenCode authority without an observation.
    modes: Object.freeze(['default']),
    ordinaryOnly: true,
  }),
})

export const STRUCTURED_RUNTIME_IDS = Object.freeze(Object.keys(RUNTIMES))
export const structuredRuntimeMetadata = (runtime) => RUNTIMES[runtime] || null
export const structuredRuntimeForCommand = (command) => {
  const bin = path.basename(String(command || '')).toLowerCase()
  return Object.values(RUNTIMES).find((runtime) => runtime.command === bin)?.id || null
}
export const defaultStructuredMode = (runtime) => structuredRuntimeMetadata(runtime)?.defaultMode || 'default'
export const structuredRuntimeSupportsMode = (runtime, mode) => structuredRuntimeMetadata(runtime)?.modes?.includes(mode) === true
export const structuredRuntimeSupportsFlow = (runtime) => structuredRuntimeMetadata(runtime)?.flow === true
export const structuredRuntimeRoleSupported = (runtime, lane = {}) => {
  const metadata = structuredRuntimeMetadata(runtime)
  if (!metadata) return false
  if (!metadata.ordinaryOnly) return true
  return !lane.flowRole && lane.sliceType !== 'review' && lane.sliceType !== 'plan'
}
// This is deliberately semantic rather than a list of native tool names. The
// bridge may expose an MCP tool, an SDK hook, or ACP registration underneath.
export const structuredRuntimeCapability = (runtime, capabilityId) => (
  runtimeSupportsCapability(runtime, capabilityId) ? runtimeCapability(capabilityId) : null
)
export const structuredModeLocked = ({ flowRole, sliceType } = {}) => (
  flowRole === 'conductor' || flowRole === 'reviewer' || sliceType === 'review'
)
export const structuredModeForSlice = (runtime, lane = {}) => {
  if (!structuredRuntimeRoleSupported(runtime, lane)) return null
  if (lane.flowRole !== 'reviewer' && lane.sliceType !== 'review') return lane.mode
  // Claude review lanes run in bypassPermissions so they never raise a permission card. Their
  // read-only enforcement is the deny-by-default allowlist in review-lane-policy.mjs, wired in
  // claude-session.mjs PreToolUse — NOT plan mode. Codex keeps its native 'review' mode and
  // Hermes keeps its plan-mode reviewer gate (scoped below), so neither behaviour changes.
  if (runtime === 'claude' && lane.sliceType === 'review') return 'bypassPermissions'
  if (structuredRuntimeSupportsMode(runtime, 'review')) return 'review'
  if (structuredRuntimeSupportsMode(runtime, 'plan')) return 'plan'
  return lane.mode
}
export const structuredModesForLane = (runtime, lane = {}) => {
  const modes = structuredRuntimeMetadata(runtime)?.modes || []
  return structuredModeLocked(lane) && modes.includes(lane.mode) ? [lane.mode] : modes
}
export const shouldDeferStructuredRuntime = ({ runtime, defer, cwd, flowSessionId, flowTaskKey, models } = {}) => {
  const metadata = structuredRuntimeMetadata(runtime)
  // Some ACP agents publish their model catalog only from session/new or
  // session/resume. A brand-new lane must perform that zero-inference handshake
  // before its first prompt or the model picker has no truthful choices to show.
  // Once the exact catalog is persisted, the normal lazy-start policy resumes.
  if (metadata?.catalogRequiresSession && !(Array.isArray(models) && models.length)) return false
  return !!defer || (!cwd && !flowSessionId && !flowTaskKey)
}
