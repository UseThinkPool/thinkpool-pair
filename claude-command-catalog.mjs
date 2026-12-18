// Claude Code's SDK init payload is an *advertisement*, not a headless command
// contract.  In particular, 2.1.206 advertises TUI/profile commands (`/agents`,
// `/config`, `/doctor`, …) which are not safe or meaningful in a shared room.
// Keep the room catalog deliberately small and evidence-based:
//
//   1. bridge-owned controls work through the existing room controls;
//   2. `/compact` and `/clear` are the native lifecycle commands proven on the
//      streaming Agent SDK path (the bridge sends both as single-block turns); and
//   3. a discovered slash name is exposed only when the same init event calls it
//      an installed Skill.  Skills are structured prompt invocations, unlike
//      Claude Code's interactive/profile command palette.
//
// The exclusion lists below deny Claude Code's NATIVE commands of those names. Some
// of the same names (`fast`, `review`) are served by the room itself through the
// shared CODE_ROOM_COMMANDS catalog (command-catalog.mjs); that is intended — the
// room's /fast and /review have bridge semantics, Claude Code's TUI ones do not.
//
// This is also an explicit command matrix for the 2.1.206 probe.  Everything
// outside the allow path is intentionally omitted; `CLAUDE_COMMAND_EXCLUSIONS`
// records the high-risk/interactive families so a later SDK change cannot turn
// discovery into accidental exposure.

const cleanName = (value) => {
  const name = String(typeof value === 'object' ? value?.name : value || '')
    .trim()
    .replace(/^\/+/, '')
  return /^[A-Za-z0-9][A-Za-z0-9:_-]*$/.test(name) ? name : ''
}

const stringMeta = (value) => {
  if (!value || typeof value !== 'object') return {}
  const description = String(value.description || '').trim()
  const inputHint = String(value.inputHint || value.input_hint || value.input?.hint || '').trim()
  return {
    ...(description ? { description } : {}),
    ...(inputHint ? { inputHint } : {}),
  }
}

export const CLAUDE_COMMAND_MATRIX = Object.freeze({
  '/clear': Object.freeze({ description: 'clear context · confirms', owner: 'bridge-control' }),
  '/compact': Object.freeze({ description: 'compact context', owner: 'sdk-lifecycle' }),
  '/model': Object.freeze({ description: 'pick model — opens selector', owner: 'bridge-control' }),
  '/usage': Object.freeze({ description: 'session usage and provider limits', owner: 'bridge-control' }),
  '<installed-skill>': Object.freeze({ description: 'run an installed Claude skill', owner: 'sdk-skill' }),
})

// Exclusions are grouped by why the room cannot safely implement them.  This
// is intentionally a deny-list *and* a default-deny catalog: unknown future
// slash names stay hidden until they have an explicit structured contract.
export const CLAUDE_COMMAND_EXCLUSIONS = Object.freeze({
  profileOrIdentity: Object.freeze(['agents', 'color', 'config', 'rename', 'team-onboarding']),
  credentialsOrUpdates: Object.freeze(['claude-api', 'mcp', 'update-config']),
  diagnosticsOrUpload: Object.freeze(['debug', 'doctor', 'heapdump', 'insights']),
  hiddenAgentOrAutomation: Object.freeze(['__remote-workflow', 'batch', 'code-review', 'loop', 'review', 'schedule', 'security-review']),
  unsafeInteractive: Object.freeze(['design', 'design-consent', 'design-revoke', 'fast', 'fewer-permission-prompts', 'goal', 'init', 'reload-skills', 'run']),
})

const EXCLUDED = new Set(Object.values(CLAUDE_COMMAND_EXCLUSIONS).flat())
const BRIDGE_CONTROLS = new Set(['clear', 'compact', 'model', 'recap', 'usage'])

// Convert Claude's string-only 2.1.206 payload (and a future object-shaped
// payload) into the metadata contract shared by all structured runtimes.  An
// argument-bearing future skill retains its description and input hint; no
// argument command is silently advertised as a one-tap action.
export function normalizeClaudeCommandCatalog({ slashCommands, skills } = {}) {
  const advertised = Array.isArray(slashCommands) ? slashCommands : []
  const installedSkills = new Set((Array.isArray(skills) ? skills : []).map(cleanName).filter(Boolean))
  const byName = new Map()

  for (const command of advertised) {
    const name = cleanName(command)
    if (!name || EXCLUDED.has(name)) continue
    const allowed = BRIDGE_CONTROLS.has(name) || installedSkills.has(name)
    if (!allowed || byName.has(name)) continue
    const canonical = CLAUDE_COMMAND_MATRIX[`/${name}`]
    const supplied = stringMeta(command)
    byName.set(name, {
      name: `/${name}`,
      description: supplied.description || canonical?.description || `Run installed Claude skill: /${name}`,
      ...(supplied.inputHint ? { inputHint: supplied.inputHint } : {}),
    })
  }

  // Room controls remain available on older SDK init shapes that omit the raw
  // slash list.  They are ordered first because they have bridge support.
  const controls = ['clear', 'compact', 'model', 'usage'].map((name) => byName.get(name) || ({
    name: `/${name}`,
    description: CLAUDE_COMMAND_MATRIX[`/${name}`].description,
  }))
  const skillsOnly = [...byName.entries()]
    .filter(([name]) => !BRIDGE_CONTROLS.has(name))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, command]) => command)
  return [...controls, ...skillsOnly]
}

// Claude's own /review is a pull-request workflow that fans out hidden subagents the
// room cannot show. The room's /review means what Codex's native one means: review the
// uncommitted changes in this lane's worktree. The bridge sends this as a visible turn.
export function claudeReviewPrompt(focus = '') {
  const extra = String(focus || '').trim()
  return [
    'Review the uncommitted changes in this working tree: staged, unstaged, and untracked files (use git status, git diff, and git diff --cached).',
    'Look for correctness bugs, regressions, security problems, and missing or broken tests.',
    'This is a read-only review: do not edit files, commit, push, or run commands that change repository or host state.',
    'Report findings ranked by severity, each with file:line and a concrete failure scenario. If you find nothing worth fixing, say so plainly.',
    ...(extra ? [`Focus: ${extra}`] : []),
  ].join(' ')
}
