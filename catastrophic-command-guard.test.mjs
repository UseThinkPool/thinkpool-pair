import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import { inspectCatastrophicCommand } from './catastrophic-command-guard.mjs'

const blocked = (command, options = {}) => inspectCatastrophicCommand({ command, cwd: '/work/repo', home: '/home/max', ...options })

test('blocks broad machine and workspace destruction', () => {
  for (const command of [
    'rm -rf /',
    'sudo rm -rf "$HOME"',
    'rm -rf ./*',
    'bash -c "rm -rf /"',
    'mkfs.ext4 /dev/sda1',
    'dd if=/dev/zero of=/dev/disk4 bs=1m',
    'diskutil eraseDisk APFS Empty /dev/disk4',
    'shutdown -h now',
    ':(){ :|:& };:',
  ]) assert.equal(blocked(command).blocked, true, command)
})

test('blocks remote repository deletion, protected history rewrites, and secret extraction', () => {
  for (const command of [
    'gh repo delete owner/repo --yes',
    'git push --force origin main',
    'git push origin --delete production',
    'cat ~/.ssh/id_ed25519',
    'printenv OPENAI_API_KEY',
  ]) assert.equal(blocked(command).blocked, true, command)
})

test('allows ordinary recoverable work and quoted examples', () => {
  for (const command of [
    'rm -rf dist',
    'git reset --hard HEAD',
    'git clean -fd .',
    'git push --force-with-lease origin feature/safety',
    'truncate -s 0 app.log',
    'printf "%s\\n" "rm -rf /"',
    'npm run build',
  ]) assert.equal(blocked(command).blocked, false, command)
})

const runHook = (script, payload) => spawnSync(process.execPath, [fileURLToPath(new URL(script, import.meta.url))], {
  encoding: 'utf8',
  input: JSON.stringify(payload),
})

test('Codex PreToolUse adapter denies in bypass-compatible hook shape and allows safe commands', () => {
  const denied = runHook('./codex-catastrophic-command-hook.mjs', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf /' }, permission_mode: 'bypassPermissions', cwd: '/work/repo' })
  assert.equal(denied.status, 0, denied.stderr)
  assert.equal(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, 'deny')
  const allowed = runHook('./codex-catastrophic-command-hook.mjs', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf dist' }, permission_mode: 'bypassPermissions', cwd: '/work/repo' })
  assert.equal(allowed.status, 0, allowed.stderr)
  assert.equal(allowed.stdout, '')
})

test('Hermes shell adapter blocks catastrophic terminal calls and hidden delegation, but allows safe commands', () => {
  const denied = runHook('./hermes-delegation-guard.mjs', { tool_name: 'terminal', tool_input: { command: 'dd if=/dev/zero of=/dev/disk4' }, cwd: '/work/repo' })
  assert.equal(JSON.parse(denied.stdout).action, 'block')
  const delegated = runHook('./hermes-delegation-guard.mjs', { tool_name: 'delegate_task', tool_input: {} })
  assert.equal(JSON.parse(delegated.stdout).action, 'block')
  const allowed = runHook('./hermes-delegation-guard.mjs', { tool_name: 'terminal', tool_input: { command: 'npm test' }, cwd: '/work/repo' })
  assert.deepEqual(JSON.parse(allowed.stdout), {})
  const synthetic = runHook('./hermes-delegation-guard.mjs', { tool_name: 'terminal', tool_input: { command: 'echo hello' }, extra: { tool_input: { command: 'rm -rf /' }, cwd: '/work/repo' } })
  assert.equal(JSON.parse(synthetic.stdout).action, 'block')
})

test('Claude universal PreToolUse path checks catastrophe before all permission-mode auto-allows', () => {
  const source = fs.readFileSync(fileURLToPath(new URL('./claude-session.mjs', import.meta.url)), 'utf8')
  const guardAt = source.indexOf('const catastrophicDeny = catastrophicPreToolHookDecision')
  const autoAllowAt = source.indexOf('const auto = autoAllow', guardAt)
  assert.ok(guardAt > 0)
  assert.ok(autoAllowAt > guardAt)
  assert.match(source.slice(guardAt, autoAllowAt), /if \(catastrophicDeny\) return catastrophicDeny/)
})
