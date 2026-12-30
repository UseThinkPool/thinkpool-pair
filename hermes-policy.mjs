// Bridge-owned Hermes ACP schema policy. This is intentionally a small, pure
// contract: Python receives only this JSON and fails closed for anything else.
import { PEER_MCP_TOOLS, PEER_READ_MCP_TOOLS } from './cross-terminal.mjs'
import { ROOM_FILE_DELIVERY_TOOL } from './room-file-delivery.mjs'
import { AUTOMATION_MCP_TOOLS, AUTOMATION_READ_MCP_TOOLS } from './code-automations.mjs'

export const HERMES_POLICY_VERSION = 1
export const HERMES_QUESTION_MCP_TOOL = 'request_user_input'
export const MCP_FLIGHT_RECORDER_TOOL = 'read_mcp_flight_recorder'
export const PROJECT_INTELLIGENCE_TOOL = 'project_intelligence'
// Owner-verified personal profile tools. The bridge exposes them only where
// personalProfileToolsAvailable(entry) holds; Hermes must request exactly the same.
// propose_profile only records a pending Remember this? offer; it never writes.
export const PERSONAL_PROFILE_MCP_TOOLS = Object.freeze(['read_profile', 'update_profile', 'propose_profile'])

export const CODING_TOOLS = Object.freeze([
  'web_search', 'web_extract', 'terminal', 'process', 'read_file', 'write_file',
  'patch', 'search_files', 'vision_analyze', 'skills_list', 'skill_view',
  'browser_navigate', 'browser_snapshot', 'browser_click',
  'browser_type', 'browser_scroll', 'browser_back', 'browser_press',
  'browser_get_images', 'browser_vision', 'browser_console', 'browser_cdp',
  'browser_dialog', 'todo', 'memory', 'execute_code',
])

// Hermes 1.x runs the agent in its own gateway process, renamed some tools and
// replaced the per-action browser tools. `skill_manage` and `browser_vault` stay
// out on purpose: 0.x lanes never had them either.
export const GATEWAY_CODING_TOOLS = Object.freeze([
  'web_search', 'web_extract', 'terminal', 'process_manage', 'read_file', 'write_file',
  'patch', 'search_files', 'vision_analyze', 'skills_list', 'skill_view',
  'browser_exec', 'browser_cdp', 'browser_dialog', 'todo_list', 'memory', 'execute_code',
])
// Named toolsets the isolated profile gives ACP sessions. `no_mcp` keeps the
// profile's own MCP servers out; the lane's thinkpool server is per session.
export const HERMES_GATEWAY_TOOLSETS = Object.freeze([
  'web', 'terminal', 'file', 'browser', 'vision', 'skills', 'todo', 'memory', 'code_execution', 'no_mcp',
])

const READ_ONLY_TOOLS = Object.freeze(['read_file', 'search_files'])
// Hermes providers advertise capabilities conditionally (for example browser
// CDP/dialog support depends on the installed browser integration).  These are
// the only builtins an ordinary lane must have to do useful coding
// work; the complete coding allowlist above remains permitted when available.
export const ESSENTIAL_CODING_TOOLS = Object.freeze([
  'terminal', 'process', 'read_file', 'write_file', 'patch', 'search_files',
])
const GATEWAY_ESSENTIAL_CODING_TOOLS = Object.freeze([
  'terminal', 'process_manage', 'read_file', 'write_file', 'patch', 'search_files',
])
const ROLE_REQUIRED = Object.freeze({
  ordinary: [...PEER_MCP_TOOLS, ...AUTOMATION_MCP_TOOLS, HERMES_QUESTION_MCP_TOOL, MCP_FLIGHT_RECORDER_TOOL, PROJECT_INTELLIGENCE_TOOL, ROOM_FILE_DELIVERY_TOOL, 'spawn_terminal', 'close_terminal'],
  plan: [],
  'manual-review': ['run_review_check', 'read_review_file'],
})

export function hermesRoleFor({ sliceType } = {}) {
  if (sliceType === 'review') return 'manual-review'
  return 'ordinary'
}

export function hermesPolicyForRole(role, { mcpTools } = {}) {
  if (!Object.hasOwn(ROLE_REQUIRED, role)) throw new Error(`Unknown Hermes role policy: ${role}`)
  const supplied = Array.isArray(mcpTools) ? mcpTools.map(String).filter(Boolean) : ROLE_REQUIRED[role]
  const required = ROLE_REQUIRED[role]
  // Ordinary worker leaves deliberately lack spawn/close. Main-lane proof is
  // enforced by requiredMcpTools at dispatch; keep this schema usable for a
  // non-delegating ordinary child without widening it.
  const automationMinimum = supplied.some((tool) => AUTOMATION_MCP_TOOLS.includes(tool)) ? AUTOMATION_MCP_TOOLS : []
  const minimum = role === 'ordinary' ? [...PEER_MCP_TOOLS, ...automationMinimum, HERMES_QUESTION_MCP_TOOL, MCP_FLIGHT_RECORDER_TOOL, PROJECT_INTELLIGENCE_TOOL, ROOM_FILE_DELIVERY_TOOL] : required
  for (const tool of minimum) if (!supplied.includes(tool)) throw new Error(`Hermes ${role} policy is missing required thinkpool tool ${tool}`)
  const restricted = role === 'plan' || role === 'manual-review'
  const builtinTools = restricted ? READ_ONLY_TOOLS : CODING_TOOLS
  const requiredBuiltinTools = restricted ? READ_ONLY_TOOLS : ESSENTIAL_CODING_TOOLS
  return Object.freeze({
    version: HERMES_POLICY_VERSION,
    role,
    // `builtinTools` is the role's complete approved surface, not a promise
    // that an availability-gated upstream provider implements every tool.
    builtinTools,
    requiredBuiltinTools,
    mcpServer: 'thinkpool',
    mcpTools: [...new Set(supplied)].sort(),
  })
}

export function hermesRequiredMcpTools(role, { canSpawnWorkers = false, canManageAutomations = true, canUsePersonalProfile = false, canProposeProfile = false } = {}) {
  if (role === 'ordinary') return [...PEER_MCP_TOOLS, ...(canManageAutomations ? AUTOMATION_MCP_TOOLS : []), HERMES_QUESTION_MCP_TOOL, MCP_FLIGHT_RECORDER_TOOL, PROJECT_INTELLIGENCE_TOOL, ROOM_FILE_DELIVERY_TOOL, ...(canUsePersonalProfile ? ['read_profile', 'update_profile'] : []), ...(canUsePersonalProfile && canProposeProfile ? ['propose_profile'] : []), ...(canSpawnWorkers ? ['spawn_terminal', 'close_terminal'] : [])]
  return [...ROLE_REQUIRED[role]]
}

export const HERMES_PLAN_SAFE_MCP_TOOLS = Object.freeze([...PEER_READ_MCP_TOOLS, ...AUTOMATION_READ_MCP_TOOLS, 'read_profile'])

// Keep the bridge's local /tools proof on the same canonical inventory as the
// process-local Python bootstrap.  `allBuiltinTools` lets that proof reject a
// known built-in which is not part of this role, rather than merely looking
// for a couple of required MCP names.
export function hermesExactInventory(role, options = {}) {
  const policy = hermesPolicyForRole(role, options)
  return Object.freeze({
    builtinTools: [...policy.builtinTools].sort(),
    requiredBuiltinTools: [...policy.requiredBuiltinTools].sort(),
    mcpTools: [...policy.mcpTools].sort(),
    // The two excluded upstream capabilities must be checked as forbidden too;
    // they are intentionally absent from CODING_TOOLS, not unknown to policy.
    allBuiltinTools: [...CODING_TOOLS, 'delegate_task', 'session_search'].sort(),
  })
}

export function hermesPolicyEnv(role, options = {}) {
  return JSON.stringify(hermesPolicyForRole(role, options))
}

// Hermes 1.x: the same role policy, enforced per tool call by the profile's
// pre_tool_call hook (hermes-delegation-guard.mjs) instead of an in-process patch.
// `bridgePid` ties the lane to this bridge: Hermes keeps a turn running after its
// client dies, so the hook refuses tools once the owning bridge is gone.
export function hermesGatewayLanePolicy(role, { mcpTools, cwd, bridgePid = process.pid } = {}) {
  const policy = hermesPolicyForRole(role, { mcpTools })
  const restricted = role === 'plan' || role === 'manual-review'
  return Object.freeze({
    version: HERMES_POLICY_VERSION,
    role,
    builtinTools: restricted ? READ_ONLY_TOOLS : GATEWAY_CODING_TOOLS,
    requiredBuiltinTools: restricted ? READ_ONLY_TOOLS : GATEWAY_ESSENTIAL_CODING_TOOLS,
    mcpTools: policy.mcpTools,
    cwd: String(cwd || ''),
    bridgePid,
  })
}
