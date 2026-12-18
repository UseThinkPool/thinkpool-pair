/* launcher.mjs — the one-command interactive menu for `thinkpool-pair`.
   Spec: docs/specs/2026-06-19-bridge-unified-launcher.md (Part 1).

   ONE implementation, three callers, via dependency injection:
     • bridge.mjs       → real `actions` (spawn a room bridge / installService / runLogin / …)
     • setup-prototype  → dry-run `actions` (print the command instead of running it)
     • test-launcher    → mock `actions` + scripted `io` (assert menu choice → action + args)

   detectState() is real + read-only (auth.json / provider.json / PATH agents / service
   artifact presence). runLauncher() renders the menu and calls actions.* — it NEVER runs
   anything itself, so it is safe to unit-test and safe to dry-run. */

import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { execSync } from 'node:child_process'
import { detectProvider, fetchModels, ANTHROPIC_COMPATIBLE, gatewayHint } from './byok-detect.mjs'
import { probeHermesRuntime } from './hermes-probe.mjs'
import { probeOpenCodeRuntime } from './opencode-probe.mjs'
import { probeAntigravityRuntime } from './antigravity-probe.mjs'
import { darwinServiceRunning, serviceRuntimeVersion } from './service.mjs'
import { hasSavedAccountLogin } from './auth-store.mjs'
import { loadKeepAwakePreference } from './keep-awake.mjs'

const HOME = os.homedir()
const CFG_DIR = path.join(HOME, '.thinkpool-pair')

// Version of THIS running launcher (read from the package it shipped with). Shown in the
// header so the running build is visible — and so a stale npx cache is obvious at a glance
// (header says 0.7.75 while npm @latest is 0.7.78 → time to "Restart & update the bridge").
const VERSION = (() => { try { return JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version } catch { return null } })()

export const KNOWN_AGENTS = [
  { label: 'Claude Code', cmd: 'claude', resume: ['--continue'] },
  { label: 'Codex',       cmd: 'codex' },
  { label: 'Hermes',      cmd: 'thinkpool' },
  { label: 'Antigravity', cmd: 'agy' },
  { label: 'OpenCode',    cmd: 'opencode' },
]

function onPath(c) {
  const exts = process.platform === 'win32' ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';') : ['']
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue
    for (const ext of exts) { try { if (fs.existsSync(path.join(dir, c + ext))) return true } catch { /* noop */ } }
  }
  return false
}
function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return null } }

function serviceFile(room) {
  const label = room ? `io.thinkpool.pair.${room.toLowerCase()}` : 'io.thinkpool.pair.account'
  if (process.platform === 'darwin') return path.join(HOME, 'Library', 'LaunchAgents', `${label}.plist`)
  if (process.platform === 'linux')  return path.join(HOME, '.config', 'systemd', 'user', `${label}.service`)
  const startup = path.join(process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
  return path.join(startup, `thinkpool-pair-${room || 'account'}.cmd`)
}

// Ground truth for the header: is the service actually RUNNING, not just registered?
// `launchctl load` can silently no-op, leaving a plist that never loads — file-existence
// would report "installed" while the bridge is off (the 2026-06-26 bug). A registered
// job can also be inactive with no pid, so inspect launchd's live state, not print's exit.
function serviceLoaded(room) {
  const label = room ? `io.thinkpool.pair.${room.toLowerCase()}` : 'io.thinkpool.pair.account'
  try {
    if (process.platform === 'darwin') {
      const out = execSync(`launchctl print gui/$(id -u)/${label}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      return darwinServiceRunning(out)
    }
    if (process.platform === 'linux')  { execSync(`systemctl --user is-active --quiet ${label}.service`); return true }
    return fs.existsSync(serviceFile(room)) // Windows: no daemon, file presence is the only proxy
  } catch { return false }
}

export function detectState() {
  const auth = readJson(path.join(CFG_DIR, 'auth.json'))
  const provider = readJson(path.join(CFG_DIR, 'provider.json'))
  // provider.json is written with { provider, baseUrl, model } (see provider.mjs).
  // Anything whose `provider` field is set and not "anthropic" is a custom endpoint.
  const isCustom = !!provider?.provider && provider.provider !== 'anthropic'
  const hermesInstalled = onPath('hermes')
  const hermesReady = onPath('thinkpool') && probeHermesRuntime().available
  const opencodeReady = onPath('opencode') && probeOpenCodeRuntime().available
  const antigravityReady = onPath('agy') && probeAntigravityRuntime().available
  const accountSvc = serviceLoaded(null)
  // Disk records a saved login, not current server-side revocation. Let the
  // account startup validate it even when an older bridge left a failure flag.
  const reconnectRequired = false
  return {
    loggedIn: hasSavedAccountLogin(auth),
    reconnectRequired,
    email: auth?.email || auth?.user?.email || null,
    provider: isCustom ? `Custom (${provider.baseUrl || 'endpoint'})` : 'Anthropic (default)',
    providerModel: isCustom ? (provider.model || null) : null,
    agents: KNOWN_AGENTS.filter(a => onPath(a.cmd) && (a.cmd !== 'thinkpool' || hermesReady) && (a.cmd !== 'opencode' || opencodeReady) && (a.cmd !== 'agy' || antigravityReady)),
    hermesInstalled,
    hermesReady,
    opencodeReady,
    antigravityReady,
    accountSvc,
    keepAwake: loadKeepAwakePreference(),
    serviceVersion: accountSvc ? serviceRuntimeVersion(null) : null,
    platform: process.platform,
    cwd: process.cwd(),
    version: VERSION,
  }
}

// ── colors ──
const C = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`, bold: (s) => `\x1b[1m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`, green: (s) => `\x1b[32m${s}\x1b[0m`, yellow: (s) => `\x1b[33m${s}\x1b[0m`,
}

// io: { ask(prompt)->Promise<string>, print(s) }. actions: real | dry-run | mock.
// refresh: optional () => state — re-read disk after a mutating action so the header
// reflects the change (real bridge passes detectState; tests omit it to keep the
// injected state stable).
export async function runLauncher({ actions, io, state = detectState(), refresh = null }) {
  const normalizeState = (next) => ({
    ...next,
    agents: Array.isArray(next?.agents) ? next.agents : [],
    loggedIn: !!next?.loggedIn,
    reconnectRequired: !!next?.reconnectRequired,
    accountSvc: !!next?.accountSvc,
    keepAwake: next?.keepAwake === true,
    serviceVersion: typeof next?.serviceVersion === 'string' && next.serviceVersion ? next.serviceVersion : null,
    platform: next?.platform || process.platform,
    provider: next?.provider || 'Anthropic (default)',
    cwd: next?.cwd || process.cwd(),
    version: next?.version || VERSION,
  })
  state = normalizeState(state)
  const resync = () => { if (refresh) state = normalizeState(refresh()) }
  const askChoice = async (prompt, options, def = 1) => {
    options.forEach((o, i) => io.print(`    ${C.cyan(String(i + 1))})  ${o.label}${o.hint ? '  ' + C.dim(o.hint) : ''}`))
    const a = await io.ask(`\n  ${prompt} ${C.dim(`[${def}]`)} ${C.cyan('▸')} `)
    const n = parseInt(a, 10)
    return Number.isInteger(n) && n >= 1 && n <= options.length ? n - 1 : def - 1
  }
  const askYesNo = async (q, def = true) => {
    const a = (await io.ask(`  ${q} ${C.dim(def ? '[Y/n]' : '[y/N]')} ${C.cyan('▸')} `)).toLowerCase()
    return a ? a[0] === 'y' : def
  }

  const header = () => {
    io.print('')
    io.print('  ' + C.dim('┌ ') + C.bold('thinkpool-pair') + C.dim(' ' + '─'.repeat(40)))
    io.print(`  ${C.dim('│ launcher ')} ${state.version ? `v${state.version}` : 'version unavailable'}`)
    io.print(`  ${C.dim('│ account  ')} ${state.reconnectRequired ? C.yellow('reconnect required') : state.loggedIn ? C.green((state.email || 'linked') + ' ✓') : C.yellow('not linked')}`)
    io.print(`  ${C.dim('│ agents   ')} ${state.agents.length ? state.agents.map(a => a.label).join(', ') : C.yellow('none ready: install Claude Code, Codex, or Hermes')}`)
    io.print(`  ${C.dim('│ directory')} ${C.dim(state.cwd)}`)
    const bridgeStatus = !state.accountSvc
      ? 'not installed'
      : state.platform === 'win32'
        ? C.green('startup entry installed')
        : C.green(`running${state.serviceVersion ? ` v${state.serviceVersion}` : ' (version unavailable)'}`)
    io.print(`  ${C.dim('│ bridge   ')} ${bridgeStatus}`)
    io.print(`  ${C.dim('│ keep awake')} ${state.keepAwake ? C.green('on') + C.dim(', display may still dim') : 'off'}`)
    io.print('  ' + C.dim('└' + '─'.repeat(54)) + '\n')
  }

  // KEPT for the `npx thinkpool-pair <ROOM>` argv path (bridge.mjs) — no longer a main-menu
  // item (single-session serve was retired), but the helper stays so nothing else breaks.
  const pairRoom = async () => {
    const room = (await io.ask(`\n  Room code ${C.dim('(from /code in the web app)')} ${C.cyan('▸')} `)).toUpperCase().trim()
    if (!room) { io.print('  ' + C.yellow('no room — back to menu')); return }
    if (!state.agents.length) { io.print('\n  ' + C.yellow('No supported agent runtime is ready (Claude Code, Codex, or Hermes).')); return }
    let agent = state.agents[0]
    if (state.agents.length > 1) { io.print('\n  Share which agent?'); agent = state.agents[await askChoice('agent', state.agents.map(a => ({ label: a.label })))] }
    io.print('\n  Run mode?')
    const headless = (await askChoice('mode', [
      { label: 'Attached', hint: 'use it like your own terminal, mirrored to the web' },
      { label: 'Headless', hint: 'pure relay, drive entirely from the web' },
    ])) === 1
    let cont = false
    if (!headless && agent.resume) cont = await askYesNo(`\n  Continue your latest ${agent.label} session in this directory?`, true)
    await actions.pairRoom({ room, agentCmd: agent.cmd, resumeArgs: cont ? agent.resume : [], headless })
  }

  // Login gate for installing the always-on service, which serves EVERY hosted
  // session, so it requires an account link first. Returns true only once logged
  // in — offers to link on the spot, re-reads disk, and refuses to serve if still not.
  // (The foreground "Serve all my sessions" choice was removed 2026-12-15: the
  // menu installs the always-on service only. `npx thinkpool-pair --foreground`
  // still runs a bridge in the terminal for debugging and service-less hosts.)
  const ensureLoggedIn = async () => {
    if (state.loggedIn) return true
    io.print('\n  ' + C.yellow(state.reconnectRequired
      ? 'This bridge lost its thinkpool account link.'
      : 'You are not linked to a thinkpool account yet.'))
    if (await askYesNo('  Link this device now?', true)) { await actions.login(); resync() }
    if (!state.loggedIn) { io.print('  ' + C.yellow('login needed to serve your sessions — back to menu')); return false }
    return true
  }

  // A provider key is credentials, not an executable agent. Stop new installs
  // before they create an apparently healthy but unusable background bridge.
  const ensureAgentReady = async () => {
    if (state.agents.length) return true
    io.print('\n  ' + C.yellow('No coding agent is ready on this computer'))
    io.print('  thinkpool connects an agent already installed on this machine. It does not')
    io.print('  include one. Install and configure at least one of:')
    io.print(`\n    ${C.cyan('Claude Code')}   command: claude`)
    io.print(`    ${C.cyan('Codex')}         command: codex`)
    io.print(`    ${C.cyan('Hermes')}        command: hermes, then set up its thinkpool profile here`)
    io.print('\n  ' + C.bold('BYOK does not replace the agent. It only gives an installed agent'))
    io.print('  credentials for a model provider.')
    io.print('\n  Install one, then reopen this launcher.')
    return false
  }

  const providerMenu = async () => {
    const cur = state.provider + (state.providerModel ? `, model ${state.providerModel}` : '')
    io.print('\n  ' + C.dim('Provider settings supply model credentials. Claude Code, Codex, or Hermes must still be installed locally.'))
    const p = await askChoice('\n  provider', [
      { label: 'Anthropic (default)', hint: 'regular Claude login' },
      { label: 'Paste a key, pick a model', hint: 'auto-detects the provider · OpenRouter = any model' },
      { label: 'Custom endpoint', hint: 'enter a base url + token by hand' },
      { label: '← Back', hint: `current: ${cur}` },
    ], 4)  // Enter = Back
    if (p === 3) return
    if (p === 0) { await actions.setProvider({ kind: 'anthropic' }); resync(); io.print('\n  ' + C.green('✓ back on regular Claude.')); return }

    if (p === 1) {
      // Paste a key → detect provider → auto base url → fetch model list → pick.
      const key = (await io.ask(`\n  Paste your API key ${C.dim('(blank to cancel)')} ${C.cyan('▸')} `)).trim()
      if (!key) { io.print('  ' + C.yellow('cancelled — provider unchanged')); return }
      const det = detectProvider(key)
      if (!det.compatible) { io.print('\n  ' + C.yellow(gatewayHint(det.name))); return }
      const cfg = ANTHROPIC_COMPATIBLE[det.id]
      io.print(`\n  ${C.green('✓ detected ' + cfg.name)} ${C.dim('— fetching models…')}`)
      const models = await fetchModels({ modelsUrl: cfg.models, key, auth: cfg.auth })
      let model
      if (models.length === 0) {
        model = (await io.ask(`  Couldn't list models. Model id ${C.dim('(blank = endpoint default)')} ${C.cyan('▸')} `)).trim() || undefined
      } else if (models.length <= 40) {
        const idx = await askChoice('\n  model', models.map((m) => ({ label: m })), 1)
        model = models[idx]
      } else {
        io.print(`  ${C.dim(models.length + ' models available, e.g. ' + models.slice(0, 3).join(', ') + '…')}`)
        for (;;) {
          const q = (await io.ask(`  Type a model id or part of it ${C.dim('(blank to cancel)')} ${C.cyan('▸')} `)).trim()
          if (!q) { io.print('  ' + C.yellow('cancelled — provider unchanged')); return }
          const matches = models.filter((m) => m.toLowerCase().includes(q.toLowerCase()))
          if (matches.length === 0) { io.print('  ' + C.yellow('no match — try again')); continue }
          if (matches.length === 1) { model = matches[0]; break }
          if (matches.length <= 40) { const i = await askChoice('\n  pick', matches.map((m) => ({ label: m })), 1); model = matches[i]; break }
          io.print(`  ${C.yellow(matches.length + ' matches — narrow it down')}`)
        }
      }
      await actions.setProvider({ kind: 'custom', base: cfg.base, token: key, model })
      resync()
      io.print(`\n  ${C.green('✓ provider set.')}\n    ${cfg.name}\n    model: ${model || '(endpoint default)'}`)
      return
    }

    // p === 2 — manual custom endpoint (kept as a fallback; blank line aborts each step).
    const base = (await io.ask(`\n  Base url ${C.dim('(blank to cancel · SDK appends /v1/messages)')} ${C.cyan('▸')} `)).trim()
    if (!base) { io.print('  ' + C.yellow('cancelled — provider unchanged')); return }
    const token = (await io.ask(`  API token ${C.dim('(blank to cancel)')} ${C.cyan('▸')} `)).trim()
    if (!token) { io.print('  ' + C.yellow('cancelled — provider unchanged')); return }
    const model = (await io.ask(`  Model ${C.dim('(blank = endpoint default · e.g. glm-4.6)')} ${C.cyan('▸')} `)).trim()
    await actions.setProvider({ kind: 'custom', base, token, model: model || undefined })
    resync()
    io.print(`\n  ${C.green('✓ provider set to custom.')}\n    base url: ${state.provider}\n    model:    ${state.providerModel || '(endpoint default)'}`)
  }

  const settingsMenu = async () => {
    for (;;) {
      const options = [
        { key: 'provider', label: 'Provider', hint: `current: ${state.provider}` },
        { key: 'account', label: 'Account', hint: state.reconnectRequired ? 'reconnect required' : state.loggedIn ? `linked: ${state.email || 'yes'}` : 'not linked' },
        { key: 'awake', label: 'Keep computer awake', hint: `${state.keepAwake ? 'ON' : 'off'} · the screen can still dim, lock, and turn off` },
      ]
      if (state.hermesInstalled) options.push({ key: 'hermes', label: state.hermesReady ? 'Hermes profile' : 'Set up Hermes', hint: state.hermesReady ? 'isolated profile ready' : 'set up isolated profile + delegation guard' })
      options.push({ key: 'back', label: 'Back to main menu', hint: '' })
      const picked = options[await askChoice('\n  change', options, options.length)]
      if (picked.key === 'back') return
      if (picked.key === 'provider') await providerMenu()
      else if (picked.key === 'account') { await actions.login(); resync(); return }
      else if (picked.key === 'awake') {
        if (state.keepAwake) {
          const changed = await actions.setKeepAwake({ enabled: false })
          if (changed === false) continue
          state = { ...state, keepAwake: false }
          resync()
          io.print('\n  ' + C.green('✓ keep-awake is off. The computer may sleep normally.'))
        } else {
          io.print('\n  ' + C.yellow('Important: keep-awake changes this computer’s power behavior'))
          io.print('  While the bridge runs, thinkpool will prevent the computer itself from')
          io.print('  automatically sleeping. This can use substantially more battery and may')
          io.print('  also block suspend requests on some Linux systems.')
          io.print('\n  ' + C.green('It does NOT keep the screen on. Display dimming, screen locking, and'))
          io.print('  display sleep continue to work normally. Closing a laptop lid may still')
          io.print('  sleep it, depending on the operating system and power settings.')
          if (await askYesNo('\n  Enable keep-awake while the thinkpool bridge runs?', false)) {
            const changed = await actions.setKeepAwake({ enabled: true })
            if (changed === false) continue
            state = { ...state, keepAwake: true }
            resync()
            io.print('\n  ' + C.green('✓ keep-awake is on. Your screen is still free to dim and turn off.'))
          } else io.print('\n  ' + C.yellow('unchanged: keep-awake remains off.'))
        }
      }
      else if (picked.key === 'hermes') {
        const setup = await askChoice('\n  Hermes profile', [
          { label: 'Clone active profile', hint: 'copies provider/config explicitly; fresh thinkpool session history' },
          { label: 'Create clean profile', hint: 'no copied credentials or bundled skills; configure provider afterward' },
          { label: 'Back', hint: '' },
        ], 3)
        if (setup !== 2) { await actions.setupHermes({ mode: setup === 0 ? 'clone' : 'clean' }); resync() }
      }
    }
  }

  // ── menu loop ──
  // Every choice (install / restart / uninstall / settings / provider) does its work,
  // prints its notes, and RETURNS — so the loop always drops you back at the menu. The
  // trailing "press Enter" lands on every returning path. Before a service exists the
  // ONLY way to serve is installing the always-on service (2026-12-15: the foreground
  // "Serve all my sessions" choice is gone; `--foreground` on the argv path remains for
  // debugging). Once the service exists → maintain it (update/restart or remove). No
  // single-room serve is offered (that was `npx thinkpool-pair <ROOM>`, still on argv).
  for (;;) {
    header()
    io.print('  ' + C.bold('What do you want to do?') + '\n')
    // The leading slots swap on whether the always-on service is already installed.
    const items = state.accountSvc
      ? [
          state.platform === 'win32'
            ? { key: 'restart', label: 'Update startup entry', hint: 'installs the latest version; relaunch the bridge window to apply' }
            : { key: 'restart', label: 'Restart & update bridge', hint: 'install the latest published version; sessions resume' },
          { key: 'uninstall', label: 'Remove background service', hint: 'stop serving your sessions on this device' },
        ]
      : [
          { key: 'service', label: 'Always-on background service', hint: 'serves all your sessions; survives reboot, restarts on crash' },
        ]
    items.push({ key: 'settings', label: 'Settings', hint: `provider · account · keep-awake ${state.keepAwake ? 'ON' : 'off'}${state.hermesInstalled ? ' · Hermes profile' : ''}` })
    items.push({ key: 'quit', label: 'Quit', hint: '' })
    const pick = items[await askChoice('choose', items)]
    if (pick.key === 'quit') return
    if (pick.key === 'service') {
      if (await ensureAgentReady() && await ensureLoggedIn()) {
        const installed = await actions.installService({ room: null })
        if (installed === true) {
          if (!actions.relaunchLauncher || await actions.relaunchLauncher()) return
        }
        resync()
      }
    }
    else if (pick.key === 'restart') {
      const updated = await actions.restartUpdateService({ room: null })
      // Keep the person inside the launcher. A confirmed service update may have
      // installed a newer package than this process has in memory, so hand the same
      // TTY to the exact verified runtime instead of dumping back to the shell.
      if (updated === true) {
        if (!actions.relaunchLauncher || await actions.relaunchLauncher()) return
      }
      resync()
    }
    else if (pick.key === 'uninstall') { await actions.uninstallService({ room: null }); resync() }
    else if (pick.key === 'settings') await settingsMenu()
    await io.ask('\n  ' + C.dim('press Enter to return to the menu…'))
  }
}
