// Host-local picker visibility for installed coding agents.
//
// Installation remains detection truth: hiding a runtime does not uninstall it
// or prevent an explicit bridge command from opening it. This preference only
// controls which installed runtimes the web offers in human-facing terminal
// pickers. The file is shared by the account supervisor and its room children,
// so one dashboard toggle applies to every room served by this bridge.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const PICKER_AGENT_COMMANDS = ['claude', 'codex', 'thinkpool', 'agy', 'opencode']

const root = () => process.env.TP_PAIR_ROOT || path.join(os.homedir(), '.thinkpool-pair')
const defaultFile = () => path.join(root(), 'agent-visibility.json')
const normalize = (command) => String(command || '').toLowerCase() === 'hermes'
  ? 'thinkpool'
  : String(command || '').toLowerCase()

export function loadHiddenAgentCommands({ file = defaultFile(), fsImpl = fs } = {}) {
  try {
    const saved = JSON.parse(fsImpl.readFileSync(file, 'utf8'))
    return new Set((Array.isArray(saved?.hidden) ? saved.hidden : [])
      .map(normalize)
      .filter((command) => PICKER_AGENT_COMMANDS.includes(command)))
  } catch {
    return new Set()
  }
}

export function agentVisibilityStates(commands, { hidden = loadHiddenAgentCommands() } = {}) {
  const found = new Set((Array.isArray(commands) ? commands : []).map(normalize))
  const states = PICKER_AGENT_COMMANDS
    .filter((command) => found.has(command))
    .map((cmd) => ({ cmd, enabled: !hidden.has(cmd) }))
  // A corrupt or hand-edited preference must not leave the "+" action with no
  // valid runtime. The first installed product runtime is the safe recovery.
  if (states.length > 0 && !states.some((agent) => agent.enabled)) states[0].enabled = true
  return states
}

export function setAgentPickerVisibility(command, enabled, {
  installed = [],
  file = defaultFile(),
  fsImpl = fs,
} = {}) {
  const cmd = normalize(command)
  if (!PICKER_AGENT_COMMANDS.includes(cmd)) return { ok: false, error: 'unknown agent runtime' }
  const states = agentVisibilityStates(installed, { hidden: loadHiddenAgentCommands({ file, fsImpl }) })
  if (!states.some((agent) => agent.cmd === cmd)) return { ok: false, error: 'agent runtime is not installed' }
  if (!enabled && states.filter((agent) => agent.enabled).length <= 1) {
    return { ok: false, error: 'keep at least one agent in the terminal picker' }
  }

  const hidden = new Set(states.filter((agent) => !agent.enabled).map((agent) => agent.cmd))
  if (enabled) hidden.delete(cmd)
  else hidden.add(cmd)

  try {
    fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    fsImpl.writeFileSync(file, JSON.stringify({ hidden: [...hidden] }, null, 2), { mode: 0o600 })
    try { fsImpl.chmodSync(file, 0o600) } catch { /* best-effort hardening */ }
  } catch {
    return { ok: false, error: 'could not save agent visibility' }
  }
  return { ok: true, agents: agentVisibilityStates(installed, { hidden }) }
}
