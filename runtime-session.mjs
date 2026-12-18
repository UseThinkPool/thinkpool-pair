import { startClaudeSession } from './claude-session.mjs'
import { startCodexSession } from './codex-session.mjs'
import { startHermesSession } from './hermes-session.mjs'
import { startOpenCodeSession } from './opencode-session.mjs'
import { startAntigravitySession } from './antigravity-session.mjs'
import { assertRuntimeCapability } from './runtime-contract.mjs'

const FACTORIES = Object.freeze({
  claude: startClaudeSession,
  codex: startCodexSession,
  hermes: startHermesSession,
  opencode: startOpenCodeSession,
  antigravity: startAntigravitySession,
})

export function startStructuredSession(runtime, options) {
  const factory = FACTORIES[runtime]
  if (!factory) throw new Error(`Unsupported structured runtime: ${runtime}`)
  // A runtime may be a valid protocol adapter yet intentionally unavailable to
  // Flow and structural review roles.  Reject before process launch.
  if ((runtime === 'opencode' || runtime === 'antigravity') && (options?.flowRole || options?.sliceType === 'review' || options?.sliceType === 'plan')) {
    throw new Error(`${runtime === 'antigravity' ? 'Antigravity' : 'OpenCode'} runtime selection rejected: structural_role_unsupported`)
  }
  // Every live adapter has a native interrupt boundary. Assert the semantic
  // contract here so an accidental registry/runtime divergence fails at launch,
  // rather than silently accepting a provider-specific fallback later.
  assertRuntimeCapability({ runtime, capabilityId: 'terminal_interrupt', input: {} })
  return factory(options)
}
