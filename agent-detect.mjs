// One installed-agent detector shared by the room bridge and account supervisor.
// Both surfaces announce the same machine; they must not disagree about which
// coding CLIs it can open merely because they publish on different channels.
import fs from 'node:fs'
import path from 'node:path'

export const KNOWN_AGENT_COMMANDS = [
  'claude', 'codex', 'thinkpool', 'agy', 'gemini', 'aider', 'cursor-agent',
  'opencode', 'copilot', 'goose', 'crush', 'qwen',
]

export function commandOnPath(command, { env = process.env, platform = process.platform, fsImpl = fs } = {}) {
  const exts = platform === 'win32'
    ? (env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';')
    : ['']
  const delimiter = platform === 'win32' ? ';' : path.delimiter
  for (const dir of (env.PATH || '').split(delimiter)) {
    if (!dir) continue
    for (const ext of exts) {
      try { if (fsImpl.existsSync(path.join(dir, command + ext))) return true } catch { /* unreadable path entry */ }
    }
  }
  return false
}

export function installedAgentCommands(options) {
  return KNOWN_AGENT_COMMANDS.filter((command) => commandOnPath(command, options))
}
