#!/usr/bin/env node
// Hermes shell hook: preserve the visible-lane delegation boundary and apply
// the same non-bypassable catastrophic-command policy as Claude and Codex.
import { inspectCatastrophicTool } from './catastrophic-command-guard.mjs'

let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { input += chunk })
process.stdin.on('end', () => {
  let payload = null
  try { payload = JSON.parse(input) } catch { /* malformed hook input fails closed below */ }
  if (!payload) {
    process.stdout.write(`${JSON.stringify({ action: 'block', message: 'thinkpool safety hook received malformed input and failed closed.' })}\n`)
    return
  }
  if (payload.tool_name === 'delegate_task') {
    process.stdout.write(`${JSON.stringify({ action: 'block', message: 'thinkpool blocks hidden Hermes delegation. Open visible thinkpool lanes instead.' })}\n`)
    return
  }
  if (payload.tool_name === 'terminal') {
    const decision = inspectCatastrophicTool({
      toolName: 'terminal',
      input: payload.extra?.tool_input || payload.tool_input || payload.input || payload.arguments,
      cwd: payload.extra?.cwd || payload.cwd,
    })
    if (!decision.command) {
      process.stdout.write(`${JSON.stringify({ action: 'block', message: 'thinkpool catastrophic-command guard received no terminal command and failed closed.' })}\n`)
      return
    }
    if (decision.blocked) {
      process.stdout.write(`${JSON.stringify({ action: 'block', message: `${decision.reason} Rule: ${decision.ruleId}.` })}\n`)
      return
    }
  }
  process.stdout.write('{}\n')
})
