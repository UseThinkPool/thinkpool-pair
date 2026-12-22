import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { HERMES_QUESTION_MCP_TOOL, HERMES_PLAN_SAFE_MCP_TOOLS, MCP_FLIGHT_RECORDER_TOOL, PROJECT_INTELLIGENCE_TOOL, hermesExactInventory, hermesPolicyForRole, hermesRequiredMcpTools, hermesRoleFor } from './hermes-policy.mjs'
import { PEER_MCP_TOOLS, PEER_READ_MCP_TOOLS } from './cross-terminal.mjs'
import { ROOM_FILE_DELIVERY_TOOL } from './room-file-delivery.mjs'
import { AUTOMATION_MCP_TOOLS, AUTOMATION_READ_MCP_TOOLS } from './code-automations.mjs'

const bridgeSource = readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')

test('Hermes role policy is exact and never exposes delegation', () => {
  const plan = hermesPolicyForRole('plan', { mcpTools: [...PEER_READ_MCP_TOOLS, ...AUTOMATION_READ_MCP_TOOLS] })
  const manualReviewer = hermesPolicyForRole('manual-review')
  for (const policy of [plan, manualReviewer]) {
    assert.equal(policy.builtinTools.includes('delegate_task'), false)
    assert.equal(policy.builtinTools.includes('session_search'), false)
  }
  assert.deepEqual(plan.builtinTools, ['read_file', 'search_files'])
  assert.deepEqual(plan.mcpTools, [...PEER_READ_MCP_TOOLS, ...AUTOMATION_READ_MCP_TOOLS].sort())
  assert.deepEqual(manualReviewer.builtinTools, ['read_file', 'search_files'])
  assert.deepEqual(manualReviewer.mcpTools, ['read_review_file', 'run_review_check'])
})

test('Hermes policy fails closed for missing role capability and role recreation', () => {
  assert.throws(() => hermesPolicyForRole('manual-review', { mcpTools: ['read_review_file'] }), /missing required/)
  assert.throws(() => hermesPolicyForRole('unknown'), /Unknown/)
  assert.equal(hermesRoleFor({ sliceType: 'review' }), 'manual-review')
  assert.equal(hermesRoleFor({}), 'ordinary')
  assert.deepEqual(hermesRequiredMcpTools('ordinary', { canSpawnWorkers: false }), [...PEER_MCP_TOOLS, ...AUTOMATION_MCP_TOOLS, HERMES_QUESTION_MCP_TOOL, MCP_FLIGHT_RECORDER_TOOL, PROJECT_INTELLIGENCE_TOOL, ROOM_FILE_DELIVERY_TOOL])
  assert.deepEqual(hermesRequiredMcpTools('ordinary', { canSpawnWorkers: true }), [...PEER_MCP_TOOLS, ...AUTOMATION_MCP_TOOLS, HERMES_QUESTION_MCP_TOOL, MCP_FLIGHT_RECORDER_TOOL, PROJECT_INTELLIGENCE_TOOL, ROOM_FILE_DELIVERY_TOOL, 'spawn_terminal', 'close_terminal'])
  assert.deepEqual(hermesRequiredMcpTools('ordinary', { canManageAutomations: false }), [...PEER_MCP_TOOLS, HERMES_QUESTION_MCP_TOOL, MCP_FLIGHT_RECORDER_TOOL, PROJECT_INTELLIGENCE_TOOL, ROOM_FILE_DELIVERY_TOOL])
  assert.deepEqual(HERMES_PLAN_SAFE_MCP_TOOLS, [...PEER_READ_MCP_TOOLS, ...AUTOMATION_READ_MCP_TOOLS, 'read_profile'])
  assert.deepEqual(
    hermesRequiredMcpTools('ordinary', { canUsePersonalProfile: true }),
    [...PEER_MCP_TOOLS, ...AUTOMATION_MCP_TOOLS, HERMES_QUESTION_MCP_TOOL, MCP_FLIGHT_RECORDER_TOOL, PROJECT_INTELLIGENCE_TOOL, ROOM_FILE_DELIVERY_TOOL, 'read_profile', 'update_profile'],
    'a known coding room does not advertise propose_profile',
  )
  assert.deepEqual(
    hermesRequiredMcpTools('ordinary', { canUsePersonalProfile: true, canProposeProfile: true }),
    [...PEER_MCP_TOOLS, ...AUTOMATION_MCP_TOOLS, HERMES_QUESTION_MCP_TOOL, MCP_FLIGHT_RECORDER_TOOL, PROJECT_INTELLIGENCE_TOOL, ROOM_FILE_DELIVERY_TOOL, 'read_profile', 'update_profile', 'propose_profile'],
    'an eligible Assistant-room lane gets propose_profile too',
  )
  assert.equal(HERMES_PLAN_SAFE_MCP_TOOLS.includes('propose_profile'), false, 'plan mode can read the profile, never propose')
  assert.throws(
    () => hermesPolicyForRole('ordinary', { mcpTools: ['read_terminal', 'spawn_terminal', 'close_terminal'] }),
    /missing required thinkpool tool list_sessions/,
  )
  assert.deepEqual(hermesExactInventory('manual-review'), {
    builtinTools: ['read_file', 'search_files'],
    requiredBuiltinTools: ['read_file', 'search_files'],
    mcpTools: ['read_review_file', 'run_review_check'],
    allBuiltinTools: hermesExactInventory('manual-review').allBuiltinTools,
  })
})

test('the ordinary role allows the complete coding surface but requires only essential coding tools', () => {
  for (const role of ['ordinary']) {
    const policy = hermesPolicyForRole(role)
    assert.ok(policy.builtinTools.includes('browser_cdp'))
    assert.ok(policy.builtinTools.includes('browser_dialog'))
    assert.deepEqual(policy.requiredBuiltinTools, ['terminal', 'process', 'read_file', 'write_file', 'patch', 'search_files'])
  }
})

test('Hermes canonical peer inventory matches the shared MCP server registration', () => {
  for (const name of PEER_MCP_TOOLS) {
    assert.match(bridgeSource, new RegExp(`tool\\(\\s*['\"]${name}['\"]`), `${name} must remain registered on the shared server`)
  }
  assert.match(bridgeSource, /partner\\'s shared rooms over the pair bus/)
  assert.match(bridgeSource, /partner\\'s shared room over the pair bus/)
  assert.match(bridgeSource, /authorized durable cloud transcript takes over when the partner bridge is offline/)
  assert.match(bridgeSource, new RegExp(`tool\\(\\s*['"]${HERMES_QUESTION_MCP_TOOL}['"]`))
  assert.match(bridgeSource, new RegExp(`tool\\(\\s*['"]${MCP_FLIGHT_RECORDER_TOOL}['"]`))
  assert.match(bridgeSource, new RegExp(`registerTool\\(\\s*['"]${PROJECT_INTELLIGENCE_TOOL}['"]`))
  assert.match(bridgeSource, /answerFormat: 'hermes'/)
})
