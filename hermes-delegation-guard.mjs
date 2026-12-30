#!/usr/bin/env node
// Hermes shell hook: preserve the visible-lane delegation boundary and apply
// the same non-bypassable catastrophic-command policy as Claude and Codex.
//
// With --lane-policy (Hermes 1.x) it is also the lane's tool allowlist: 1.x runs
// the agent in its own gateway process, where the bridge cannot patch the tool
// surface. The bridge writes one policy file per native session next to this
// script; a call without a live, matching policy is blocked.
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { inspectCatastrophicTool } from './catastrophic-command-guard.mjs'

const lanePolicyMode = process.argv.includes('--lane-policy')
const LANE_MCP_TOOL = /^mcp__(?:editor_thinkpool_[0-9a-f]+|thinkpool)__([a-z0-9_]+)$/i

const reply = (value) => process.stdout.write(`${JSON.stringify(value)}\n`)
const block = (message) => reply({ action: 'block', message })

function readLanePolicy(payload) {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'hermes-lanes')
  for (const id of [payload.session_id, payload.extra?.conversation_id]) {
    if (typeof id !== 'string' || !id) continue
    const file = path.join(dir, `${createHash('sha256').update(id).digest('hex')}.json`)
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { /* missing or unreadable: try the next id */ }
  }
  return null
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false
  try { process.kill(pid, 0); return true } catch (error) { return error?.code === 'EPERM' }
}

function laneRefusal(payload, policy) {
  if (!policy || policy.version !== 1 || !Array.isArray(policy.builtinTools) || !Array.isArray(policy.mcpTools)) {
    return 'thinkpool has no active lane for this Hermes session, so the tool was not run. Restart the thinkpool terminal.'
  }
  if (!processAlive(policy.bridgePid)) return 'The thinkpool bridge that owns this lane is not running, so the tool was not run.'
  const name = String(payload.tool_name || '')
  const mcp = name.match(LANE_MCP_TOOL)?.[1]
  if (mcp ? policy.mcpTools.includes(mcp) : policy.builtinTools.includes(name)) return null
  return policy.role === 'ordinary'
    ? `thinkpool does not allow the Hermes tool ${name} in this lane.`
    : `This thinkpool lane is read-only (${policy.role}); ${name} is not available.`
}

function decide(input) {
  let payload = null
  try { payload = JSON.parse(input) } catch { /* malformed hook input fails closed below */ }
  if (!payload || typeof payload !== 'object') return block('thinkpool safety hook received malformed input and failed closed.')
  if (payload.tool_name === 'delegate_task') return block('thinkpool blocks hidden Hermes delegation. Open visible thinkpool lanes instead.')
  const policy = lanePolicyMode ? readLanePolicy(payload) : null
  if (payload.tool_name === 'terminal') {
    const toolInput = payload.extra?.tool_input || payload.tool_input || payload.input || payload.arguments
    // In 1.x the hook's own cwd is the Hermes install, so use the lane's folder.
    // The model picks `workdir`; judge the command from both places.
    const laneCwd = payload.extra?.cwd || (lanePolicyMode && policy?.cwd) || payload.cwd
    const workdir = lanePolicyMode && typeof toolInput?.workdir === 'string' && toolInput.workdir
      ? path.resolve(laneCwd || '/', toolInput.workdir.replace(/^~(?=\/|$)/, process.env.HOME || '~'))
      : null
    for (const cwd of new Set([laneCwd, workdir || laneCwd])) {
      const decision = inspectCatastrophicTool({ toolName: 'terminal', input: toolInput, cwd })
      if (!decision.command) return block('thinkpool catastrophic-command guard received no terminal command and failed closed.')
      if (decision.blocked) return block(`${decision.reason} Rule: ${decision.ruleId}.`)
    }
  }
  if (lanePolicyMode) {
    const refusal = laneRefusal(payload, policy)
    if (refusal) return block(refusal)
  }
  return reply({})
}

let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { input += chunk })
process.stdin.on('end', () => decide(input))
