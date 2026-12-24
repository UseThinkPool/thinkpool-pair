// Runtime-neutral Code-room command catalog. Native runtimes publish very
// different surfaces: Claude mixes skills with TUI commands, Codex App Server
// publishes no slash catalog, and Hermes publishes ACP metadata. Keep the safe
// room controls here so all three runtimes share names, descriptions, hints,
// and routing while runtime-owned commands remain evidence-gated.

const command = (name, description, route, inputHint, runtimes = ['claude', 'codex', 'hermes', 'opencode', 'antigravity']) => Object.freeze({
  name,
  description,
  route,
  ...(inputHint ? { inputHint } : {}),
  runtimes: Object.freeze(runtimes),
})

export const CODE_ROOM_COMMANDS = Object.freeze([
  command('/side', 'ask or investigate without interrupting this terminal', 'side', 'task'),
  command('/help', 'list commands available in this lane', 'control'),
  command('/status', 'runtime, model, permissions, and busy state', 'control'),
  command('/usage', 'session usage and provider limits', 'control'),
  command('/recap', 'one-line recap of this terminal (Claude Code native)', 'control', null, ['claude']),
  command('/context', 'current context-window usage', 'control'),
  command('/diff', 'Git changes and branch status', 'control'),
  command('/find', 'find relevant files in this repository', 'control', 'query'),
  command('/compact', 'compact context', 'runtime', null, ['claude', 'codex', 'hermes', 'opencode']),
  command('/clear', 'clear context · confirms', 'clear', null, ['claude', 'codex', 'hermes', 'opencode']),
  command('/model', 'pick model — opens selector', 'model'),
  command('/repo', 'choose the repository for this terminal (before its first message)', 'control', 'name'),
  command('/mode', 'set permission mode', 'mode', 'normal | auto-accept | plan | bypass'),
  command('/effort', 'set reasoning effort', 'effort', 'none | minimal | low | medium | high | xhigh | max | ultra', ['claude', 'codex', 'hermes', 'opencode']),
  command('/fast', 'set fast mode (supported models)', 'control', 'on | off | status', ['claude', 'codex']),
  command('/queue', 'run a prompt after the active turn', 'queue', 'prompt'),
  command('/steer', 'guide the active turn', 'steer', 'prompt', ['claude', 'codex', 'hermes']),
  command('/credits', 'credit balance or plan limits', 'credits', null, ['claude', 'codex', 'hermes']),
  command('/review', 'review uncommitted changes', 'runtime', null, ['claude', 'codex']),
  command('/learn', 'turn this terminal\'s work into a reusable skill (owner approves)', 'runtime', null, ['claude']),
  command('/skills', 'learned skills: list, on, off, auto on|off, keep <id>, discard <id>, restore <name>', 'control', null, ['claude']),
  command('/forget', 'archive a learned skill (owner approves)', 'control', 'name', ['claude']),
  // Runs in the sender's browser against their own account, on every runtime.
  command('/undo', 'undo the last memory change', 'profile'),
])

// Native catalogs are runtime evidence, never portable session metadata.
// Claude's adapter default-denies raw SDK commands and passes only proven room
// controls plus installed Skills. Hermes' isolated ACP bootstrap owns its safe
// native catalog. Codex App Server publishes no native slash catalog, so a
// restored/foreign list must not manufacture one. Compatibility aliases stay
// callable at their runtime boundary without remaining discoverable.
const NATIVE_COMMAND_POLICY = Object.freeze({
  claude: Object.freeze({ accept: true, hidden: Object.freeze(new Set(['/flow'])) }),
  codex: Object.freeze({ accept: false, hidden: Object.freeze(new Set(['/flow'])) }),
  hermes: Object.freeze({ accept: true, hidden: Object.freeze(new Set(['/flow', '/reasoning'])) }),
})

const cleanRuntime = (runtime) => runtime === 'thinkpool' ? 'hermes' : runtime
const cleanName = (value) => {
  const raw = typeof value === 'string' ? value : value?.name
  const name = `/${String(raw || '').trim().replace(/^\/+/, '')}`
  return /^\/[A-Za-z0-9][A-Za-z0-9:_-]*$/.test(name) ? name : ''
}

const normalizeNative = (value) => {
  const name = cleanName(value)
  if (!name) return null
  if (typeof value === 'string') return { name, description: 'runtime command', route: 'runtime' }
  const description = String(value?.description || '').trim() || 'runtime command'
  const inputHint = String(value?.inputHint || value?.input_hint || value?.input?.hint || '').trim()
  const route = String(value?.route || '').trim() || 'runtime'
  return { name, description, route, ...(inputHint ? { inputHint } : {}) }
}

// Merge native metadata into the shared catalog without allowing a runtime to
// redefine the routing of a bridge-owned control. Unknown native commands are
// retained only after the runtime-specific adapter has already allowlisted them.
export function commandCatalogForRuntime(runtime, nativeCommands = []) {
  const id = cleanRuntime(runtime)
  const nativePolicy = NATIVE_COMMAND_POLICY[id] || NATIVE_COMMAND_POLICY.codex
  const byName = new Map()
  for (const item of CODE_ROOM_COMMANDS) {
    if (!item.runtimes.includes(id)) continue
    byName.set(item.name, {
      name: item.name,
      description: item.description,
      route: item.route,
      ...(item.inputHint ? { inputHint: item.inputHint } : {}),
    })
  }
  for (const raw of (Array.isArray(nativeCommands) ? nativeCommands : [])) {
    const item = normalizeNative(raw)
    if (!item || !nativePolicy.accept || nativePolicy.hidden.has(item.name)) continue
    const shared = byName.get(item.name)
    const hermesNativeControl = id === 'hermes' && ['/help', '/status', '/context', '/credits'].includes(item.name)
    byName.set(item.name, shared
      ? { ...item, ...shared, description: item.description === 'runtime command' ? shared.description : item.description, ...(item.inputHint ? { inputHint: item.inputHint } : {}), ...(hermesNativeControl ? { route: 'runtime' } : {}) }
      : item)
  }
  return [...byName.values()]
}

// What the composer's "/" popup suggests, in this order (Maks, 2026-12-24). Every
// other catalog command, and any installed skill, still runs when typed in full
// and is listed by /help: they either have a button, repeat another command, or
// are easier to ask for in plain words.
export const POPUP_COMMANDS = Object.freeze([
  '/side', '/compact', '/clear', '/usage', '/diff', '/recap', '/queue', '/undo',
])

// Memory belongs to Assistant rooms, and in a coding room "/undo" would read as
// undoing code. Typing it still works there, because a direct "remember this"
// can save a memory in any room.
const ASSISTANT_ROOM_ONLY = new Set(['/undo'])

export function popupCommandsForRuntime(runtime, { assistantRoom = false } = {}) {
  const id = cleanRuntime(runtime)
  return POPUP_COMMANDS
    .map((name) => CODE_ROOM_COMMANDS.find((item) => item.name === name))
    .filter((item) => item?.runtimes.includes(id) && (assistantRoom || !ASSISTANT_ROOM_ONLY.has(item.name)))
}

export const commandNeedsInput = (item) => !!String(item?.inputHint || '').trim()

export function commandHelpLine(commands) {
  return (Array.isArray(commands) ? commands : [])
    .map((item) => `${item.name}${item.inputHint ? ` <${item.inputHint}>` : ''}`)
    .join('  ')
}

export function normalizePermissionMode(value) {
  const mode = String(value || '').trim().toLowerCase().replace(/[\s_-]+/g, '')
  if (['normal', 'default', 'manual'].includes(mode)) return 'default'
  if (['auto', 'autoaccept', 'autoacceptedits', 'acceptedits'].includes(mode)) return 'acceptEdits'
  if (mode === 'plan') return 'plan'
  if (['bypass', 'bypasspermissions', 'fullauto'].includes(mode)) return 'bypassPermissions'
  return null
}

// Command catalogs are session chrome, but their ACP system event is also the
// lifecycle-ready signal. Keep those concerns separate so a reconstructed
// identical catalog cannot swallow warm/recap/auto-resume work.
export function reconcileCommandCatalog({ current, incoming, onChanged, onLifecycle } = {}) {
  const hasIncoming = Array.isArray(incoming) && incoming.length > 0
  const duplicate = hasIncoming && JSON.stringify(current || []) === JSON.stringify(incoming)
  if (hasIncoming && !duplicate) onChanged?.(incoming)
  onLifecycle?.({ duplicate, hasIncoming })
  return duplicate
}
