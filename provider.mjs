/* ─────────────────────────────────────────────────────────────
   provider.mjs — per-machine LLM provider choice for the thinkpool
   bridge. Lets a Code room run on ANY Anthropic-compatible endpoint
   (Z.ai GLM, OpenRouter, a local proxy, …) instead of plain Anthropic,
   INDEPENDENT of the launching shell. Why this exists: the launchd
   service does NOT source ~/.zshrc, so a shell `export ANTHROPIC_*` can
   never reach a serviced bridge — its spawned Claude children fall back
   to the host's claude.ai login and hit the Anthropic spend wall.
   provider.json is the bridge's OWN source of truth.

   applyProviderEnv() runs once at the top of bridge.mjs (the universal
   entry point), BEFORE any child is spawned. It sets ANTHROPIC_BASE_URL
   / ANTHROPIC_AUTH_TOKEN / ANTHROPIC_MODEL on process.env. Because the
   account-supervisor spawn (account.mjs) and the Agent-SDK env
   (claude-session.mjs) both spread `...process.env`, the choice reaches
   every code session with no other change. Default (no file, or
   provider:"anthropic") = the host's regular Claude login, untouched.

   CLI-agent-compatible ONLY. The bridge spawns the `claude` CLI, which
   talks the Anthropic Messages API — so the base url MUST be an
   Anthropic-compatible root (the SDK appends /v1/messages). An OpenAI-
   style /v1/chat/completions endpoint will NOT work. Common roots:
     Z.ai GLM    → https://api.z.ai/api/anthropic
     OpenRouter  → https://openrouter.ai/api

   CLI (dispatched from bridge.mjs):
     npx thinkpool-pair provider                                            # show current
     npx thinkpool-pair provider custom --base <url> --token <key> [--model <m>]   # any Anthropic-compatible endpoint
     npx thinkpool-pair provider anthropic                                  # reset to Claude
   ───────────────────────────────────────────────────────────── */
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { pairCli } from './command-guidance.mjs'

const DIR = path.join(os.homedir(), '.thinkpool-pair')
const FILE = path.join(DIR, 'provider.json')

function ensureDir() { try { fs.mkdirSync(DIR, { recursive: true }) } catch { /* noop */ } }
function opt(args, flag) { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined }

export function loadProvider() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { return null }
}

export function saveProvider(p) {
  ensureDir()
  fs.writeFileSync(FILE, JSON.stringify(p, null, 2), { mode: 0o600 })
}

/**
 * Merge the persisted provider choice (or TP_* env overrides) into
 * process.env. Call once at startup, before spawning any child. Idempotent.
 * A no-op for the default Anthropic provider — we only ever SET the custom
 * vars, never clobber a host's real Claude login env. Env vars win over the
 * file so a one-off launch can flip providers without writing anything.
 *
 * Provider-name-agnostic: any provider saved to provider.json (glm, custom,
 * a leftover openrouter file, …) is handled by one branch that only cares
 * that baseUrl/authToken are present.
 * @returns {{provider:string,baseUrl?:string,model?:string,source:string}}
 */
export function applyProviderEnv() {
  const cfg = loadProvider() || {}
  const provider = (process.env.TP_PROVIDER || cfg.provider || 'anthropic').toLowerCase()
  if (provider === 'anthropic' || !provider) return { provider: 'anthropic', source: 'default' }

  const baseUrl   = process.env.TP_ANTHROPIC_BASE_URL   || cfg.baseUrl
  const authToken = process.env.TP_ANTHROPIC_AUTH_TOKEN || cfg.authToken
  const model     = process.env.TP_ANTHROPIC_MODEL      || cfg.model
  if (!baseUrl || !authToken) {
    process.stderr.write(`\n  ◇ provider "${provider}" is set but is missing baseUrl/authToken.\n    Finish setup:  ${pairCli('provider', 'custom', '--base', '<url>', '--token', '<key>')}\n    Falling back to regular Claude for now.\n`)
    return { provider: 'anthropic', source: 'incomplete' }
  }
  process.env.ANTHROPIC_BASE_URL = baseUrl
  process.env.ANTHROPIC_AUTH_TOKEN = authToken
  if (model) process.env.ANTHROPIC_MODEL = model
  return { provider, baseUrl, model, source: cfg.provider ? 'file' : 'env' }
}

/** CLI handler for `thinkpool-pair provider [...]`. */
export async function runProvider(args) {
  const sub = (args[0] || '').toLowerCase()

  // ── show ──
  if (!sub || sub === 'show' || sub === 'status') {
    const cfg = loadProvider()
    if (!cfg || cfg.provider === 'anthropic' || !cfg.provider) {
      console.error('\n  ◆ provider: anthropic (regular Claude login) — the default.\n')
    } else {
      console.error(`\n  ◆ provider: ${cfg.provider}\n    base url: ${cfg.baseUrl || '(unset)'}\n    model:    ${cfg.model || '(unset)'}\n    token:    ${cfg.authToken ? cfg.authToken.slice(0, 8) + '…' : '(unset)'}\n`)
    }
    return
  }

  // ── reset to Anthropic ──
  if (sub === 'anthropic' || sub === 'clear' || sub === 'reset') {
    try { fs.unlinkSync(FILE) } catch { /* noop */ }
    console.error('\n  ✓ provider reset to anthropic (regular Claude login).\n')
    return
  }

  // ── any Anthropic-compatible endpoint ──
  if (sub === 'custom') {
    const token   = opt(args, '--token') || opt(args, '--key')
    const baseUrl = opt(args, '--base')  || opt(args, '--base-url')
    const model   = opt(args, '--model')
    if (!token || !baseUrl) {
      console.error(
        '\n  ✗ custom needs --base <url> and --token <key>. [--model <name>] is optional.\n' +
        '    The base url is the Anthropic-compatible root the SDK appends /v1/messages to:\n' +
        '      Z.ai GLM    → https://api.z.ai/api/anthropic\n' +
        '      OpenRouter  → https://openrouter.ai/api\n' +
        '    Restart the bridge (or its launchd service) to apply.\n'
      )
      process.exit(1)
    }
    saveProvider({ provider: 'custom', baseUrl, authToken: token, model: model || undefined, savedAt: Date.now() })
    console.error(`\n  ✓ provider set to custom.\n    base url: ${baseUrl}\n    model:    ${model || '(default)'}\n    token:    ${token.slice(0, 8)}…\n    Restart the bridge (or its launchd service) to apply.\n`)
    return
  }

  console.error(
    '\n  usage:\n' +
    `    ${pairCli('provider')}                                            # show current\n` +
    `    ${pairCli('provider', 'custom', '--base', '<url>', '--token', '<key>', '[--model <m>]')}   # any Anthropic-compatible endpoint\n` +
    `    ${pairCli('provider', 'anthropic')}                                  # reset to Claude\n\n` +
    '  common base urls (SDK appends /v1/messages):\n' +
    '    Z.ai GLM    → https://api.z.ai/api/anthropic\n' +
    '    OpenRouter  → https://openrouter.ai/api\n'
  )
  process.exit(1)
}
