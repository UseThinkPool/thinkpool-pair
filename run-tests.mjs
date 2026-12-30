#!/usr/bin/env node
// bridge/run-tests.mjs — the bridge contract suite runner.
//
// WHY THIS EXISTS (2026-07-10). `test:bridge` used to be a single `&&` chain of
// ~18 commands covering 27 test files. Two failures compounded:
//
//   1. NOT SELF-SUFFICIENT. The bridge has its OWN package.json; a root
//      `npm ci` does not install it. On a fresh checkout / worktree with no
//      `bridge/node_modules`, the 3rd command (test-permission-gate →
//      claude-session.mjs → @anthropic-ai/claude-agent-sdk) died with an opaque
//      ERR_MODULE_NOT_FOUND. `build-before-push-main.sh` runs `test:bridge` and
//      exits 2 on failure, so *pushing to main was refused* on any host lacking
//      bridge deps. CI was green only because ci.yml runs `npm ci` in bridge/
//      first — the exact asymmetry the 2026-06-23 CI fix noted and then left
//      pointing the other way.
//
//   2. THE `&&` CHAIN LIED ABOUT COVERAGE. A failure at command 3 skipped the
//      remaining 24 files and reported "1 failure". A suite that stops at the
//      first red and reports a count is misrepresenting what it checked.
//
// So: ensure deps exist (or fail with an actionable message, never an opaque
// module error), then run EVERY file, collect failures, and report a true
// count. One file's failure never hides another's.
//
// Exit codes — three answers, not two (the house convention):
//   0  PASS      every test file ran and passed.
//   1  FAIL      every test file ran; N of them failed.
//   2  UNPROVEN  the suite could not run at all (deps missing/uninstallable).
//                NOT a pass, and distinct from "your code is broken".
//
// Env:
//   BRIDGE_TESTS_NO_INSTALL=1   skip the auto-install (prove the message path)

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const BRIDGE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(BRIDGE, '..')

// npm may hoist package dependencies above bridge/ (as it does in the packed
// artifact harness), so ask Node's real resolver instead of assuming a layout.
function hasSdk() {
  try { return existsSync(createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk')) } catch { return false }
}

// --- the suite ------------------------------------------------------------
// Each entry is ONE file in ONE process. The old chain grouped several files
// under a single `node --test`; node's test runner already forks per file, so
// splitting them is semantically identical and buys precise per-file results.
const MOCKS = ['--test', '--experimental-test-module-mocks']
const TEST = ['--test']

const EXPLICIT_SUITE = [
  ['host-capacity.test.mjs', TEST],
  ['mfa-resilience.test.mjs', TEST],
  ['mfa-resilience.wiring.test.mjs', TEST],
  ['host-memory.test.mjs', TEST],
  ['host-memory.runtime.test.mjs', TEST],
  ['launcher-continuity.test.mjs', TEST],
  ['keep-awake.test.mjs', TEST],
  ['thinkpool-room-prompt.test.mjs', TEST],
  ['context-contract.test.mjs', TEST],
  ['dispatch-lease.test.mjs', TEST],
  ['e2e-lease.test.mjs', TEST],
  ['reap-terminal.test.mjs', TEST],
  ['terminal-row-reconcile.test.mjs', TEST],
  ['dispatch-permission-cleanup.test.mjs', TEST],
  ['permission-rules.test.mjs', TEST],
  ['design-edit.test.mjs', TEST],
  ['realtime-auth.test.mjs', TEST],
  ['structured-dispatch.test.mjs', TEST],
  ['test-turn-stall-watchdog.mjs', []],
  ['test-auto-update.mjs', []],
  ['test-command-guidance.mjs', []],
  ['test-supervisor-ready.mjs', []],
  ['test-permission-gate.mjs', []],
  ['catastrophic-command-guard.test.mjs', TEST],
  ['test-seq.mjs', []],
  ['test-event-bounds.mjs', []],
  ['evidence-citations.test.mjs', TEST],
  ['test-session-store.mjs', []],
  ['test-replay-gap-ab.mjs', []],
  ['replay-transport.test.mjs', TEST],
  ['test-history-paging.mjs', []],
  ['test-session-search.mjs', []],
  ['test-history-ab.mjs', []],
  ['test-singleton-lock.mjs', []],
  ['test-structured-cid.mjs', []],
  ['test-token-refresh.mjs', []],
  ['test-refresh-lock.mjs', []],
  ['test-bridge-enroll.mjs', []],
  ['test-transcript-sanitize.mjs', []],
  ['sanitize-resume.test.mjs', MOCKS],
  ['claude-session-resilience.test.mjs', MOCKS],
  ['claude-session-continuation.test.mjs', MOCKS],
  ['claude-session-recovery.test.mjs', MOCKS],
  ['claude-parity.test.mjs', MOCKS],
  ['haiku-suggest-provider.test.mjs', MOCKS],
  ['terminal-name.test.mjs', TEST],
  ['command-catalog.test.mjs', TEST],
  ['repo-search.test.mjs', TEST],
  ['code-event-contract.test.mjs', TEST],
  ['error-recovery.test.mjs', TEST],
  ['pair-control-authority.test.mjs', TEST],
  ['scheduled-runs.test.mjs', TEST],
  ['scheduled-run-admission.test.mjs', TEST],
  ['pair-bus.test.mjs', TEST],
  ['room-privacy.test.mjs', TEST],
  ['worker-approval.test.mjs', TEST],
  ['exit-policy.test.mjs', TEST],
  ['exit-policy.wiring.test.mjs', TEST],
  ['owner-token-env.wiring.test.mjs', TEST],
  ['cloud-session-transcript.test.mjs', TEST],
  ['direct-pair-room.test.mjs', TEST],
  ['cross-session-relay-name.test.mjs', TEST],
  ['voice-briefs.test.mjs', TEST],
  ['account-briefs.test.mjs', TEST],
  ['account-briefs.wiring.test.mjs', TEST],
  ['personal-profile.test.mjs', TEST],
  ['package-boundary.test.mjs', TEST],
  ['lane-lifecycle.test.mjs', TEST],
  ['lane-work-snapshot.test.mjs', TEST],
  ['lane-status.test.mjs', TEST],
  ['test-cross-terminal.mjs', []],
  ['test-serve-dir.mjs', []],
  ['test-usage-summary.mjs', []],
  ['model-prices.test.mjs', []],
  ['test-context-windows.mjs', []],
  ['test-serve-consent.mjs', []],
  ['switch-provider.test.mjs', TEST],
  ['provider-group.test.mjs', TEST],
  ['effective-lane-model.test.mjs', TEST],
  ['provider-resilience.test.mjs', TEST],
  ['codex-event-mapper.test.mjs', TEST],
  ['codex-images.test.mjs', TEST],
  ['abort-turn-barrier.test.mjs', TEST],
  ['codex-session.test.mjs', TEST],
  ['codex-app-server.test.mjs', TEST],
  ['codex-mcp-http.test.mjs', TEST],
  ['acp-client.test.mjs', TEST],
  ['opencode-runtime.test.mjs', TEST],
  ['antigravity-runtime.test.mjs', TEST],
  ['hermes-event-mapper.test.mjs', TEST],
  ['hermes-session.test.mjs', TEST],
  ['hermes-probe.test.mjs', TEST],
  ['hermes-gateway.test.mjs', TEST],
  ['lane-models.test.mjs', TEST],
  ['hermes-setup.test.mjs', TEST],
  ['hermes-isolation.test.mjs', TEST],
  ['hermes-policy.test.mjs', TEST],
  ['hermes-acp-bootstrap.test.mjs', TEST],
  ['review-check.test.mjs', TEST],
  ['manual-review-snapshot.test.mjs', TEST],
  ['runtime-registry.test.mjs', TEST],
  ['runtime-skill-parity.test.mjs', TEST],
  ['reasoning-effort.test.mjs', TEST],
  ['runtime-contract.test.mjs', TEST],
  ['lane-worktree.test.mjs', TEST],
  ['resume-session.test.mjs', TEST],
  ['repo-roots.test.mjs', TEST],
  ['branch-checkpoint.test.mjs', TEST],
  ['lane-continuation.test.mjs', TEST],
  ['interrupted-resume.test.mjs', TEST],
  ['model-catalog-wiring.test.mjs', TEST],
  ['session-boot-policy.test.mjs', TEST],
  ['recap.test.mjs', TEST],
  ['recap.wiring.test.mjs', TEST],
  ['side-handoff-stall.test.mjs', MOCKS],
  ['side-lane.test.mjs', TEST],
  ['worker-completion.test.mjs', TEST],
  ['public-proof.test.mjs', TEST],
  ['viewport.test.mjs', TEST],
  ['ask-user-question.test.mjs', TEST],
  ['test-sdk-regression.mjs', TEST],
  ['agent-notify.test.mjs', TEST],
  ['agent-detect.test.mjs', TEST],
  ['supabase-key.test.mjs', TEST],
]

// Every conventional Node test is part of the contract suite by default. Keep
// EXPLICIT_SUITE for non-conventional scripts and the few tests that need
// special Node flags, then discover the ordinary files from disk. This makes a
// newly added *.test.mjs/*.test.js/*.sync.test.js test runnable immediately,
// instead of relying on a second hand-maintained list to remember it.
const conventionalTestFiles = readdirSync(BRIDGE)
  .filter((file) => /(?:\.test\.mjs|\.test\.js|\.sync\.test\.js)$/.test(file))
  .sort()
const explicitFiles = new Set(EXPLICIT_SUITE.map(([file]) => file))
const discoveredSuite = conventionalTestFiles
  .filter((file) => !explicitFiles.has(file))
  .map((file) => [file, TEST])
const SUITE = [...EXPLICIT_SUITE, ...discoveredSuite]

// These contracts deliberately inspect readable source layout with regexes.
// The normal source suite always runs them. A protected packed artifact has the
// same module graph and exports but no human-readable formatting, so rerunning
// source-shape assertions there would test the minifier's whitespace instead
// of product behavior. The packed harness reports the exact skip count and runs
// every remaining behavioral contract against the clean-installed artifact.
const SOURCE_SHAPE_TESTS = new Set([
  'exit-policy.wiring.test.mjs',
  'owner-token-env.wiring.test.mjs',
  'provider-missing.wiring.test.mjs',
  'crosspost-hop.wiring.test.mjs',
  'mfa-resilience.wiring.test.mjs',
  'audit-transport-wiring.test.mjs',
  'catastrophic-command-guard.test.mjs',
  'account-briefs.wiring.test.mjs',
  'personal-terminal.wiring.test.mjs',
  'profile-offers.wiring.test.mjs',
  'ask-user-question.test.mjs',
  'codex-session.test.mjs',
  'code-event-contract.test.mjs',
  'cross-session-relay-name.test.mjs',
  'design-edit.test.mjs',
  'dispatch-lease.test.mjs',
  'hermes-policy.test.mjs',
  'host-capacity.test.mjs',
  'host-memory.runtime.test.mjs',
  'lane-status.test.mjs',
  'manual-review-snapshot.test.mjs',
  'model-catalog-wiring.test.mjs',
  'mockup-delivery.wiring.test.mjs',
  'past-work-search.wiring.test.mjs',
  'pending-permission-clear.test.mjs',
  'provider-resilience.test.mjs',
  'provider-seal.wiring.test.mjs',
  'recap.wiring.test.mjs',
  'review-lane-policy.wiring.test.mjs',
  'spawned-lane-policy.wiring.test.mjs',
  'scheduled-runs.test.mjs',
  'session-boot-policy.test.mjs',
  'side-handoff-carry.test.mjs',
  'side-handoff-r3.test.mjs',
  'side-handoff-r4.test.mjs',
  'side-lane.test.mjs',
  'steer-latency.test.mjs',
  'structured-dispatch.test.mjs',
  'terminal-name.test.mjs',
  'terminal-row-reconcile.test.mjs',
  'test-auto-update.mjs',
  'test-command-guidance.mjs',
  'test-bridge-enroll.mjs',
  'test-serve-consent.mjs',
  'thinkpool-room-prompt.test.mjs',
  'viewport.test.mjs',
  'worker-completion.test.mjs',
])

// --- preflight: the suite must be able to run ------------------------------
function unproven(lines) {
  console.error('')
  console.error('⛔ bridge suite UNPROVEN — it could not run. This is NOT a pass.')
  console.error('')
  for (const l of lines) console.error(`   ${l}`)
  console.error('')
  process.exit(2)
}

function ensureDeps() {
  if (hasSdk()) return

  if (process.env.BRIDGE_TESTS_NO_INSTALL === '1') {
    unproven([
      'bridge/node_modules is missing and BRIDGE_TESTS_NO_INSTALL=1 is set.',
      '',
      'The bridge has its own package.json — a root `npm ci` does not install it.',
      'Fix:  npm ci --prefix bridge',
    ])
  }

  console.error('⚙  bridge/node_modules missing — installing bridge deps (npm ci)…')
  const r = spawnSync('npm', ['ci'], { cwd: BRIDGE, stdio: 'inherit' })

  if (r.error || r.status !== 0 || !hasSdk()) {
    unproven([
      '`npm ci` in bridge/ did not produce bridge/node_modules.',
      r.error ? `spawn error: ${r.error.message}` : `npm ci exited ${r.status}`,
      '',
      'The bridge has its own package.json + package-lock.json; the root',
      '`npm ci` does not install it. Run this by hand and read the output:',
      '',
      '    npm ci --prefix bridge',
      '',
      'Offline? The bridge needs @anthropic-ai/claude-agent-sdk to even import',
      'claude-session.mjs, so the suite cannot run without a populated cache.',
    ])
  }
  console.error('⚙  bridge deps installed.\n')
}

// --- run ------------------------------------------------------------------
ensureDeps()

// Open-source mirror (UseThinkPool/thinkpool-pair, Apache-2.0). These tests read
// files that live elsewhere in the private monorepo (web client, migrations,
// skills), so the public mirror leaves them out. They always run here; in a
// standalone checkout (no ../src next to the bridge) a missing one is skipped
// with a notice instead of failing the suite. scripts/mirror-bridge.sh keeps its
// exclusion list in step with this set.
export const MONOREPO_ONLY_TESTS = new Set([
  'test-replay-gap-ab.mjs',
  'scheduled-runs.test.mjs',
  'code-automations.test.mjs',
  'viewport.test.mjs',
  'worker-completion.test.mjs',
  'provider-seal.wiring.test.mjs',
])
const standalone = !existsSync(join(ROOT, 'src', 'pages'))

const packedArtifact = process.env.TP_PACKED_ARTIFACT === '1'
const runnableSuite = packedArtifact
  ? SUITE.filter(([file]) => !SOURCE_SHAPE_TESTS.has(file))
  : SUITE
const skipped = SUITE.length - runnableSuite.length
const failed = []
for (const [file, nodeArgs] of runnableSuite) {
  const rel = `bridge/${file}`
  if (!existsSync(join(BRIDGE, file)) && standalone && MONOREPO_ONLY_TESTS.has(file)) {
    console.error(`\n· ${rel} — skipped (monorepo-only test, not part of the public mirror)`)
    continue
  }
  if (!existsSync(join(BRIDGE, file))) {
    // A suite entry naming a file that does not exist is a suite bug, not a
    // pass. Surface it as a failure rather than silently covering 26 of 27.
    console.error(`\n✘ ${rel} — MISSING from disk (suite is out of sync)`)
    failed.push(`${rel} (missing)`)
    continue
  }
  console.error(`\n── ${rel} ──`)
  const r = spawnSync(process.execPath, [...nodeArgs, join(BRIDGE, file)], {
    cwd: ROOT,
    stdio: 'inherit',
  })
  // A signal (segfault, OOM) leaves status null — that is a failure, not a pass.
  if (r.status !== 0) failed.push(r.signal ? `${rel} (signal ${r.signal})` : rel)
}

const total = runnableSuite.length
const passed = total - failed.length
console.error('\n════════════════════════════════════════════')
console.error(`  bridge suite · ${total} files · ${passed} passed · ${failed.length} failed`)
if (packedArtifact) console.error(`  packed artifact · ${skipped} source-shape contracts covered by the preceding private-source suite`)
if (failed.length) {
  console.error('')
  for (const f of failed) console.error(`   ✘ ${f}`)
  console.error('\n  RESULT: FAIL')
  console.error('════════════════════════════════════════════')
  process.exit(1)
}
console.error('  RESULT: PASS')
console.error('════════════════════════════════════════════')
