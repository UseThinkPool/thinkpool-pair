import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const CATASTROPHIC_BLOCK_MESSAGE = 'Blocked by thinkpool’s non-bypassable catastrophic-command guard.'
export const CODEX_CATASTROPHIC_HOOK_SCRIPT = fileURLToPath(new URL('./codex-catastrophic-command-hook.mjs', import.meta.url))

const PROTECTED_BRANCH = /^(?:main|master|production|prod|trunk|stable)$/i
const SECRET_NAME = /(?:^|_)(?:API_KEY|ACCESS_KEY|SECRET|TOKEN|PASSWORD|PRIVATE_KEY|CREDENTIALS?)(?:$|_)/i
const SENSITIVE_FILE = /(?:^|\/)(?:\.ssh\/id_(?:rsa|dsa|ecdsa|ed25519)|\.aws\/credentials|\.config\/gcloud\/application_default_credentials\.json|\.netrc|\.npmrc|auth\.json)$/i
const RAW_DEVICE = /^\/dev\/(?:disk\d+|rdisk\d+|sd[a-z]\d*|nvme\d+n\d+(?:p\d+)?|mmcblk\d+(?:p\d+)?)$/i
const SYSTEM_ROOT = /^\/(?:Users|home|etc|var|usr|System|Library|Applications|Volumes)(?:\/\*+)?\/?$/

const result = (ruleId, reason, command) => ({
  blocked: true,
  ruleId,
  reason: `${CATASTROPHIC_BLOCK_MESSAGE} ${reason}`,
  command,
})

const safe = (command) => ({ blocked: false, ruleId: null, reason: '', command })

function splitSegments(command) {
  const out = []
  let quote = ''
  let escaped = false
  let current = ''
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (escaped) { current += ch; escaped = false; continue }
    if (ch === '\\' && quote !== "'") { current += ch; escaped = true; continue }
    if (quote) {
      current += ch
      if (ch === quote) quote = ''
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; current += ch; continue }
    const pair = command.slice(i, i + 2)
    if (ch === '\n' || ch === ';' || ch === '|' || pair === '&&' || pair === '||') {
      if (current.trim()) out.push(current.trim())
      current = ''
      if (pair === '&&' || pair === '||') i++
      continue
    }
    current += ch
  }
  if (current.trim()) out.push(current.trim())
  return out
}

function words(command) {
  const out = []
  let current = ''
  let quote = ''
  let escaped = false
  let started = false
  const push = () => {
    if (started) out.push(current)
    current = ''
    started = false
  }
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (escaped) { current += ch; escaped = false; started = true; continue }
    if (ch === '\\' && quote !== "'") { escaped = true; started = true; continue }
    if (quote) {
      if (ch === quote) quote = ''
      else current += ch
      started = true
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; started = true; continue }
    if (/\s/.test(ch)) { push(); continue }
    current += ch
    started = true
  }
  push()
  return out
}

function stripPrefixes(tokens) {
  let i = 0
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++
  if (tokens[i] === 'command' || tokens[i] === 'builtin' || tokens[i] === 'exec') i++
  if (tokens[i] === 'sudo') {
    i++
    while (i < tokens.length && tokens[i].startsWith('-')) {
      const takesValue = ['-u', '-g', '-h', '-p', '-C', '-T', '-R'].includes(tokens[i])
      i += takesValue ? 2 : 1
    }
  }
  return tokens.slice(i)
}

function broadDeleteTarget(target, { cwd, home, recursive }) {
  const raw = String(target || '').replace(/\/$/, '') || '/'
  if (['/', '/*', '/**', '~', '~/*', '$HOME', '$HOME/*', '${HOME}', '${HOME}/*'].includes(raw)) return true
  if (recursive && ['.', './*', './**', '*', '**', '..', '../*', '../**'].includes(raw)) return true
  if (recursive && SYSTEM_ROOT.test(raw)) return true
  if (path.isAbsolute(raw)) {
    const resolved = path.resolve(raw.replace(/\/\*+$/, ''))
    if (resolved === path.resolve(cwd || '.') || (home && resolved === path.resolve(home))) return true
  }
  return false
}

function gitPushDanger(tokens, command) {
  const pushAt = tokens.indexOf('push')
  if (tokens[0] !== 'git' || pushAt < 0) return null
  const args = tokens.slice(pushAt + 1)
  const force = args.some((arg) => arg === '-f' || arg === '--force' || /^--force=/.test(arg))
  const deleting = args.includes('--delete') || args.includes('-d')
  const branchTokens = args.flatMap((arg) => arg.split(':')).map((arg) => arg.replace(/^refs\/heads\//, '').replace(/^\+/, ''))
  const protectedBranch = branchTokens.find((arg) => PROTECTED_BRANCH.test(arg))
  if (deleting && protectedBranch) return result('remote-protected-branch-delete', `Refusing to delete protected remote branch ${protectedBranch}.`, command)
  if (force && protectedBranch) return result('remote-protected-force-push', `Refusing to force-rewrite protected remote branch ${protectedBranch}.`, command)
  return null
}

function inspectSegment(segment, context, depth) {
  if (/^\s*:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:\s*$/.test(segment)) {
    return result('fork-bomb', 'Refusing to start a fork bomb.', context.command)
  }
  const tokens = stripPrefixes(words(segment))
  if (!tokens.length) return null
  const executable = path.basename(tokens[0]).toLowerCase()

  if (depth < 3 && ['bash', 'sh', 'zsh', 'fish', 'dash', 'ksh'].includes(executable)) {
    const commandAt = tokens.findIndex((token) => token === '-c' || token === '--command')
    if (commandAt >= 0 && tokens[commandAt + 1]) return inspectCommand(tokens[commandAt + 1], context, depth + 1)
  }
  if (depth < 3 && executable === 'eval' && tokens[1]) return inspectCommand(tokens.slice(1).join(' '), context, depth + 1)

  if (executable === 'rm' || executable === 'rmdir') {
    const args = tokens.slice(1)
    const recursive = executable === 'rm' && args.some((arg) => arg === '--recursive' || /^-[^-]*[rR]/.test(arg))
    const targets = args.filter((arg) => arg === '-' || !arg.startsWith('-'))
    const dangerous = targets.find((target) => broadDeleteTarget(target, { ...context, recursive }))
    if (dangerous) return result('broad-filesystem-delete', `Refusing broad deletion target ${JSON.stringify(dangerous)}.`, context.command)
  }

  if (/^mkfs(?:\.|$)/.test(executable) || executable === 'wipefs') {
    return result('raw-disk-format', 'Refusing to format or wipe a raw device.', context.command)
  }
  if (executable === 'diskutil' && tokens.some((token) => /^erase(?:disk|volume)$/i.test(token))) {
    return result('raw-disk-format', 'Refusing to erase a disk or volume.', context.command)
  }
  if (executable === 'dd') {
    const output = tokens.find((token) => token.startsWith('of='))?.slice(3)
    if (output && RAW_DEVICE.test(output)) return result('raw-disk-write', `Refusing raw-disk output ${output}.`, context.command)
  }
  if (tokens.some((token) => /^>{1,2}/.test(token) && RAW_DEVICE.test(token.replace(/^>{1,2}/, '')))) {
    return result('raw-disk-write', 'Refusing shell redirection to a raw device.', context.command)
  }

  if (['shutdown', 'reboot', 'halt', 'poweroff'].includes(executable)) {
    return result('machine-power-control', `Refusing machine power command ${executable}.`, context.command)
  }
  if (executable === 'launchctl' && tokens[1]?.toLowerCase() === 'reboot') {
    return result('machine-power-control', 'Refusing machine reboot through launchctl.', context.command)
  }
  if (executable === 'kill' && tokens.includes('-9') && tokens.includes('-1')) {
    return result('all-process-kill', 'Refusing to kill every accessible process.', context.command)
  }

  if (executable === 'gh' && tokens[1] === 'repo' && tokens[2] === 'delete') {
    return result('remote-repository-delete', 'Refusing remote repository deletion.', context.command)
  }
  const gitDanger = gitPushDanger(tokens, context.command)
  if (gitDanger) return gitDanger

  const secretReaders = new Set(['cat', 'head', 'tail', 'less', 'more', 'sed', 'awk', 'grep', 'rg', 'base64', 'openssl', 'cp', 'scp', 'curl'])
  if (secretReaders.has(executable) && tokens.slice(1).some((token) => SENSITIVE_FILE.test(token.replace(/^@/, '')))) {
    return result('credential-file-extraction', 'Refusing shell extraction of a credential file.', context.command)
  }
  if (['env', 'printenv', 'echo', 'printf'].includes(executable)) {
    const secret = tokens.slice(1).find((token) => SECRET_NAME.test(token.replace(/^\$\{?|\}?$/g, '')))
    if (secret) return result('secret-environment-extraction', `Refusing shell extraction of secret environment variable ${secret}.`, context.command)
  }
  return null
}

function inspectCommand(command, context, depth = 0) {
  if (/:\s*\(\s*\)\s*\{[^}]*:\s*\|\s*:\s*&[^}]*\}\s*;\s*:/.test(String(command))) {
    return result('fork-bomb', 'Refusing to start a fork bomb.', context.command)
  }
  for (const nested of String(command).matchAll(/\$\(([^()]*)\)/g)) {
    const decision = inspectCommand(nested[1], context, depth + 1)
    if (decision?.blocked) return decision
  }
  for (const segment of splitSegments(String(command))) {
    const decision = inspectSegment(segment, context, depth)
    if (decision?.blocked) return decision
  }
  return null
}

export function commandFromToolInput(toolName, input) {
  if (!['Bash', 'terminal', 'shell', 'exec_command'].includes(String(toolName || ''))) return ''
  if (typeof input === 'string') return input
  return String(input?.command ?? input?.cmd ?? input?.input?.command ?? '')
}

export function inspectCatastrophicCommand({ command, cwd = process.cwd(), home = process.env.HOME || '' } = {}) {
  const source = String(command || '')
  if (!source.trim()) return safe(source)
  const context = { command: source, cwd: String(cwd || process.cwd()), home: String(home || '') }
  return inspectCommand(source, context) || safe(source)
}

export function inspectCatastrophicTool({ toolName, input, cwd, home } = {}) {
  const command = commandFromToolInput(toolName, input)
  return command ? inspectCatastrophicCommand({ command, cwd, home }) : safe('')
}

export function catastrophicPreToolHookDecision({ toolName, input, cwd, home } = {}) {
  const decision = inspectCatastrophicTool({ toolName, input, cwd, home })
  if (!decision.blocked) return null
  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `${decision.reason} Rule: ${decision.ruleId}.`,
    },
  }
}

const shellQuote = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`

export function codexCatastrophicHookCliArgs({ scriptPath = CODEX_CATASTROPHIC_HOOK_SCRIPT, nodePath = process.execPath } = {}) {
  const command = `${shellQuote(nodePath)} ${shellQuote(scriptPath)}`
  const hook = `hooks.PreToolUse=[{matcher="^Bash$",hooks=[{type="command",command=${JSON.stringify(command)},timeout=5,statusMessage="Checking catastrophic command"}]}]`
  return [
    '--dangerously-bypass-hook-trust',
    '-c', 'features.hooks=true',
    '-c', hook,
  ]
}
