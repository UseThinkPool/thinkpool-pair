#!/usr/bin/env node
import { inspectCatastrophicTool } from './catastrophic-command-guard.mjs'

let raw = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { raw += chunk })
process.stdin.on('end', () => {
  try {
    const payload = JSON.parse(raw)
    const decision = inspectCatastrophicTool({
      toolName: payload?.tool_name,
      input: payload?.tool_input,
      cwd: payload?.cwd,
    })
    if (!decision.blocked) return
    process.stdout.write(`${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: `${decision.reason} Rule: ${decision.ruleId}.`,
      },
    })}\n`)
  } catch (error) {
    process.stderr.write(`thinkpool catastrophic-command guard failed closed: ${error?.message || error}\n`)
    process.exitCode = 2
  }
})
