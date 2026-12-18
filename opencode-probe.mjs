import { execFileSync } from 'node:child_process'

const clean = (value) => String(value || '').replace(/[\r\n]+/g, ' ').trim()

export function probeOpenCodeRuntime({ command = 'opencode', execFile = execFileSync, env = process.env } = {}) {
  try {
    const output = execFile(command, ['--version'], { encoding: 'utf8', env, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] })
    const version = clean(output).match(/\b(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\b/)?.[1] || null
    if (!version) return { available: false, version: null, reason: 'OpenCode did not report an exact semantic version' }
    return { available: true, version, command, package: 'opencode-ai', acpProtocol: 1 }
  } catch (error) {
    return { available: false, version: null, command, package: 'opencode-ai', reason: clean(error?.stderr || error?.message || error) || 'opencode is not installed' }
  }
}
