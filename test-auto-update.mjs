/* ─────────────────────────────────────────────────────────────
   test-auto-update.mjs — contract checks for the bridge auto-update path.
   Run: node bridge/test-auto-update.mjs   (exit 0 = HELD)

   Guards the load-bearing invariants of self-restart auto-update
   (docs/specs/2026-06-15-bridge-auto-update.md), updated 2026-06-23 for the
   PIN-BY-DEFAULT posture (commit 0355ca6 "pin the always-on service to its
   installed version (no auto-rollout)"):
     C1  PINNED DEFAULT — with no `--auto-update`, NO install tier tracks
         `@latest` and NONE sets the self-exit gate. A KeepAlive/Restart
         respawn re-runs the SAME installed @VERSION, so a bad npm publish
         can't auto-roll to every always-on machine.
     C2  OPT-IN (`--auto-update`, autoUpdate: true) — every tier then launches
         `thinkpool-pair@latest`, and the self-exit gate
         (THINKPOOL_PAIR_AUTOUPDATE=1) is set ONLY on the OS-supervised tiers
         that re-resolve @latest on restart (launchd / systemd) — NEVER on the
         Windows --supervise tier, where exit 0 stops the supervisor instead
         of pulling a new version.
     C3  The version comparator only restarts for a strictly-newer x.y.z core
         and ignores prerelease tails (never downgrade, never churn on equal).
   ───────────────────────────────────────────────────────────── */
import { applyStagedServiceUpdate, artifactScheduledRunsEnabled, buildArtifact, buildDarwinReloadHandoff, buildLinuxReloadHandoff, darwinServiceRunning, installAndConfirmService, installedScheduledRunsEnabled, provisionRuntime, retireUnmanagedBridgeLock, sanitizeServicePath, serviceActive, serviceRuntimeSnapshot, serviceRuntimeVersion, stageServiceUpdate, updateAndConfirmService, updateService, parseRunningPairVersions } from './service.mjs'
import { realtimeRecoveryDecision } from './update-gate.mjs'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import os from 'node:os'

let failures = 0
const ok = (cond, label) => { console.log(`${cond ? '✓' : '✗'} ${label}`); if (!cond) failures++ }

// Self-exit gate placement under --auto-update: launchd/systemd self-exit to
// re-resolve @latest; the Windows --supervise tier must NOT (exit 0 stops the
// supervisor instead of pulling a new version).
const gateUnderAutoUpdate = { darwin: true, linux: true, win32: false }

// ── C1: PINNED DEFAULT (no --auto-update) ─────────────────────────
// The always-on service re-runs its installed @VERSION on every respawn — no
// @latest tracking, no self-exit gate — so a bad publish can't auto-roll.
for (const plat of Object.keys(gateUnderAutoUpdate)) {
  const a = buildArtifact(plat, { room: 'ABCDE', cmdArgs: ['claude'] })
  ok(!a.content.includes('thinkpool-pair@latest'),
    `C1 ${plat}: pinned default does NOT track @latest`)
  ok(!a.content.includes('THINKPOOL_PAIR_AUTOUPDATE'),
    `C1 ${plat}: pinned default sets NO self-exit gate`)
  ok(a.content.includes('thinkpool-pair@'),
    `C1 ${plat}: pinned default still launches a pinned thinkpool-pair@<version>`)
  ok(!a.content.includes('--prefer-online'),
    `C1 ${plat}: pinned default needs no --prefer-online (exact version is immutable)`)
}

// A legacy npx service may clear only its bridge-owned cache. Clearing ~/.npm/_npx
// corrupts unrelated interactive npx processes (0.7.274 deleted account.mjs beneath
// a live launcher).
for (const plat of ['darwin', 'linux']) {
  const a = buildArtifact(plat, { room: null, version: '9.8.7', staleProof: true })
  ok(a.content.includes('.thinkpool-pair/npm-cache') && a.content.includes('NPM_CONFIG_CACHE') && !a.content.includes('.npm/_npx'),
    `C1b ${plat}: stale-proof uses only the isolated bridge npm cache`)
  ok(a.content.includes('--prefer-online'),
    `C1b ${plat}: stale-proof exact version revalidates npm metadata`)
}

// The repo-local shipping helper must delegate to the same atomic installer. It may
// not rewrite launchd arguments or delete package files itself.
{
  const here = dirname(fileURLToPath(import.meta.url))
  const updaterPath = join(here, 'update-local-service.sh')
  if (existsSync(updaterPath)) {
    const updater = readFileSync(updaterPath, 'utf8')
    ok(updater.includes('install-service') && updater.includes('NPM_CONFIG_CACHE') &&
       !updater.includes('PlistBuddy') && !/rm -rf[^\n]*\.npm\/_npx/.test(updater) &&
       !/rm -rf[^\n]*node_modules\/thinkpool-pair/.test(updater),
      'C1k local updater delegates atomically and never mutates the shared npx cache')
  }
}

// Installed services use a stable local runtime directly; npx is not in the boot path.
for (const plat of ['darwin', 'linux', 'win32']) {
  const entry = '/stable/thinkpool-pair/bridge.mjs'
  const a = buildArtifact(plat, { room: null, version: '9.8.7', runtimeEntry: entry })
  // Inspect the launch command, not arbitrary inherited PATH entries. Codex or
  // npm may itself have started the test from ~/.npm/_npx/<id>/node_modules/.bin;
  // that path being preserved for child tools does not put npx in the boot path.
  ok(a.content.includes(entry) &&
     !a.content.includes('npm exec') &&
     !a.content.includes('thinkpool-pair@9.8.7'),
    `C1c ${plat}: persistent runtime launches bridge.mjs directly without npx`)
}

{
  const linux = buildArtifact('linux', { room: null, version: '9.8.7', runtimeEntry: '/stable/bridge.mjs' })
  ok(linux.post.some((command) => command.includes('systemctl --user restart')) &&
     linux.expectedRuntime === '/stable/bridge.mjs' &&
     !linux.post.some((command) => command.includes('enable --now')),
    'C1c2 systemd replacements carry their exact runtime proof and restart the active service')
}

{
  const account = buildArtifact('darwin', { room: null, version: '9.8.7', runtimeEntry: '/stable/bridge.mjs' })
  ok(account.content.includes(`<key>WorkingDirectory</key><string>${os.homedir()}</string>`),
    'C1d account service uses stable home cwd, never the installing lane worktree')
  ok(darwinServiceRunning('state = running\npid = 123\n') && !darwinServiceRunning('state = exited\nlast exit code = 0\n'),
    'C1e launchd status requires a running state and live pid')
}

// Never persist the disposable npx execution directory in the service environment.
// A long-lived bridge inherited this path, and a later npx run replaced the package on
// disk underneath it, making `npx thinkpool-pair@0.7.237` execute 0.7.229 code.
{
  const dirty = '/usr/bin:/Users/x/.npm/_npx/deadbeef/node_modules/.bin:/opt/bin'
  ok(sanitizeServicePath(dirty, 'darwin') === '/usr/bin:/opt/bin',
    'C1f service PATH strips disposable npx execution bins')
}

// Scheduled execution is opt-in and must survive a persistent-service restart without
// widening the service environment. Only explicit boolean true serializes the fixed
// activation key; arbitrary caller strings are refused rather than escaped.
for (const plat of ['darwin', 'linux', 'win32']) {
  const enabled = buildArtifact(plat, { room: null, scheduledRuns: true })
  const disabled = buildArtifact(plat, { room: null, scheduledRuns: false })
  const hostile = buildArtifact(plat, { room: null, scheduledRuns: '1;TOKEN=secret' })
  ok(enabled.content.includes('TP_SCHEDULED_RUNS_ENABLED') &&
     !disabled.content.includes('TP_SCHEDULED_RUNS_ENABLED') &&
     !hostile.content.includes('TP_SCHEDULED_RUNS_ENABLED') &&
     !hostile.content.includes('TOKEN=secret'),
    `C1f2 ${plat}: service persists only the explicit scheduled-runs boolean`)
}

// A manual updater starts outside launchd/systemd and therefore may not inherit the
// scheduler flag. Preserve the exact capability already written into the installed
// service, while refusing missing, malformed, or injected lookalikes.
for (const [plat, installed] of Object.entries({
  darwin: '<key>TP_SCHEDULED_RUNS_ENABLED</key><string>1</string>',
  linux: 'Environment=TP_SCHEDULED_RUNS_ENABLED=1\n',
  win32: 'set "TP_SCHEDULED_RUNS_ENABLED=1"\r\n',
})) {
  const preserved = installedScheduledRunsEnabled(null, { platform: plat, readFile: () => installed })
  const replacement = buildArtifact(plat, { room: null, scheduledRuns: preserved })
  ok(preserved && replacement.content.includes('TP_SCHEDULED_RUNS_ENABLED'),
    `C1f3 ${plat}: updater preserves the installed scheduled-runs capability`)
  ok(!artifactScheduledRunsEnabled(plat, installed.replace('=1', '=1;TOKEN=secret').replace('<string>1</string>', '<string>1;TOKEN=secret</string>')),
    `C1f3 ${plat}: malformed scheduled-runs capability is refused`)
}
ok(!installedScheduledRunsEnabled(null, { platform: 'darwin', readFile: () => { throw new Error('missing') } }),
  'C1f3 missing service does not enable scheduled runs')

// A version-named runtime directory is not proof of its contents. Replace a corrupt
// 9.8.7 directory containing 1.2.3 atomically, and then reuse only the verified result.
{
  const root = mkdtempSync(join(os.tmpdir(), 'tp-runtime-'))
  const bad = join(root, '9.8.7', 'node_modules', 'thinkpool-pair')
  mkdirSync(bad, { recursive: true })
  writeFileSync(join(bad, 'bridge.mjs'), '')
  writeFileSync(join(bad, 'package.json'), JSON.stringify({ version: '1.2.3' }))
  let installs = 0
  const fakeInstall = (cmd) => {
    installs++
    const prefix = cmd.match(/--prefix '([^']+)'/)?.[1]
    const pkg = join(prefix, 'node_modules', 'thinkpool-pair')
    mkdirSync(pkg, { recursive: true })
    writeFileSync(join(pkg, 'bridge.mjs'), '')
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ version: '9.8.7' }))
  }
  const entry = provisionRuntime('9.8.7', { root, exec: fakeInstall, admit: () => ({ ok: true }), disk: () => ({ ok: true }) })
  const second = provisionRuntime('9.8.7', { root, exec: fakeInstall, admit: () => ({ ok: true }), disk: () => ({ ok: true }) })
  ok(entry === second && JSON.parse(readFileSync(join(dirname(entry), 'package.json'), 'utf8')).version === '9.8.7' && installs === 1,
    'C1g corrupt version directory is atomically replaced, then verified runtime is reused')
  rmSync(root, { recursive: true, force: true })
}

// Critical host pressure must refuse staging before npm starts, preserving the
// installed service/runtime exactly as-is.
{
  const root = mkdtempSync(join(os.tmpdir(), 'tp-runtime-pressure-'))
  let installs = 0
  let refused = false
  try {
    provisionRuntime('9.8.8', {
      root,
      exec: () => { installs++ },
      admit: () => ({ ok: false, reason: 'Host memory is critically low.' }),
      disk: () => ({ ok: true }),
    })
  } catch (error) { refused = /critically low/i.test(String(error?.message || error)) }
  ok(refused && installs === 0 && !existsSync(join(root, '9.8.8')),
    'C1g2 low memory refuses runtime staging before npm and leaves no partial target')
  rmSync(root, { recursive: true, force: true })
}

// The destructive macOS reload must be owned by a DIFFERENT launchd job before it
// boots out the account bridge. That helper then proves launchd loaded the exact runtime.
{
  const h = buildDarwinReloadHandoff({
    targetLabel: 'io.thinkpool.pair.account',
    targetFile: '/Users/x/Library/LaunchAgents/io.thinkpool.pair.account.plist',
    stagedFile: '/Users/x/.thinkpool-pair/service-update-contract.plist',
    expectedRuntime: '/Users/x/.thinkpool-pair/runtimes/9.8.7/node_modules/thinkpool-pair/bridge.mjs',
    version: '9.8.7',
    nonce: 'contract',
  })
  ok(h.helperLabel !== 'io.thinkpool.pair.account' && h.content.includes(h.helperLabel),
    'C1h reload handoff is an independent one-shot launchd job')
  ok(h.script.indexOf('bootout "$dom/$target"') < h.script.indexOf('cp "$staged_file" "$target_file"') &&
     h.script.indexOf('cp "$staged_file" "$target_file"') < h.script.indexOf('bootstrap "$dom" "$target_file"') &&
     h.script.includes('grep -F -- "$expected"') && h.script.includes('state = running') && h.script.includes('stable=$((stable+1))') &&
     h.script.includes('seq 1 480') && h.script.includes('update_handoff_verify_timeout') &&
     h.script.includes('previous service restored') && h.script.includes('update-status.json') && h.script.includes('io.thinkpool.pair.account'),
    'C1i handoff stages, reloads, allows slow connected readiness, logs timeout evidence, and rolls back on failure')

  const linuxHandoff = buildLinuxReloadHandoff({
    targetLabel: 'io.thinkpool.pair.account',
    targetFile: '/home/x/.config/systemd/user/io.thinkpool.pair.account.service',
    stagedFile: '/home/x/.thinkpool-pair/service-update-contract.service',
    expectedRuntime: '/home/x/.thinkpool-pair/runtimes/9.8.7/node_modules/thinkpool-pair/bridge.mjs',
    version: '9.8.7',
    nonce: 'contract',
  })
  ok(linuxHandoff.script.indexOf('systemctl --user stop "$unit"') < linuxHandoff.script.indexOf('cp "$staged_file" "$target_file"') &&
     linuxHandoff.script.includes('systemctl --user daemon-reload') && linuxHandoff.script.includes('\\"pid\\":$pid') &&
     linuxHandoff.script.includes('seq 1 480') && linuxHandoff.script.includes('update_handoff_verify_timeout') &&
     linuxHandoff.script.includes('previous service restored and ready'),
    'C1i3 Linux reload runs out-of-cgroup and gives process-bound readiness 240s before verified rollback')
}

// A first account-service install must retire a verified foreground/orphaned bridge
// that owns account.lock, while never signaling a PID whose command cannot be proven.
{
  let alive = true
  let removed = false
  const signals = []
  const retired = await retireUnmanagedBridgeLock({
    readLock: () => '321', removeLock: () => { removed = true },
    commandForPid: () => '/opt/node /Users/x/.thinkpool-pair/runtimes/9.8.7/node_modules/thinkpool-pair/bridge.mjs',
    alive: () => alive, signal: (_pid, sig) => { signals.push(sig); if (sig === 'SIGTERM') alive = false },
    sleep: async () => {}, stderr: { write: () => {} },
  })
  let unrelatedSignaled = false
  const refused = await retireUnmanagedBridgeLock({
    readLock: () => '654', commandForPid: () => '/usr/bin/python important.py', alive: () => true,
    signal: () => { unrelatedSignaled = true }, stderr: { write: () => {} },
  })
  ok(retired && removed && signals[0] === 'SIGTERM' && !refused && !unrelatedSignaled,
    'C1i2 first install retires only a verified thinkpool lock holder and fails closed on PID reuse')
}

{
  const versions = parseRunningPairVersions([
    'npm exec thinkpool-pair@0.7.193',
    '/node /Users/x/.thinkpool-pair/runtimes/0.7.194/node_modules/thinkpool-pair/bridge.mjs',
  ].join('\n'))
  ok(versions.has('0.7.193') && versions.has('0.7.194') && versions.size === 2,
    'C1j verifier recognizes legacy npx and stable-runtime process signatures')
}

// The installed runtime is meaningful only when the OS manager proves both a
// live process and an unambiguous exact version. A leftover artifact or an
// ambiguous command line must not become menu-side update evidence.
{
  const darwinState = serviceRuntimeSnapshot(null, {
    platform: 'darwin',
    exec: () => 'state = running\npid = 123\nprogram = /Users/x/.thinkpool-pair/runtimes/9.8.7/node_modules/thinkpool-pair/bridge.mjs\n',
  })
  const stopped = serviceRuntimeVersion(null, {
    platform: 'darwin',
    exec: () => 'state = exited\npid = 123\nprogram = /Users/x/.thinkpool-pair/runtimes/9.8.7/node_modules/thinkpool-pair/bridge.mjs\n',
  })
  const linux = serviceRuntimeVersion('ABCDE', {
    platform: 'linux',
    exec: () => 'ActiveState=active\nMainPID=456\nExecStart={ path=/Users/x/.thinkpool-pair/runtimes/9.8.7-rc.1/node_modules/thinkpool-pair/bridge.mjs ; argv[]=... }\n',
  })
  ok(darwinState?.version === '9.8.7' && darwinState?.pid === '123' && stopped === null && linux === '9.8.7-rc.1',
    'C1j2 live-runtime verifier requires a running manager process, exact version, and process generation')
  ok(serviceRuntimeVersion(null, { platform: 'win32', exec: () => { throw new Error('must not inspect an unowned process list') } }) === null,
    'C1j3 Windows Startup-folder tier reports no runtime when a live service cannot be attributed')
  ok(serviceActive(null, { platform: 'win32', exec: () => { throw new Error('must not claim Startup presence is liveness') } }) === false,
    'C1j4 Windows Startup entry is never reported as a running managed service')
}

// ── C2: OPT-IN (--auto-update / autoUpdate: true) ─────────────────
// Every tier tracks @latest; the self-exit gate is launchd/systemd-only.
for (const [plat, gate] of Object.entries(gateUnderAutoUpdate)) {
  const a = buildArtifact(plat, { room: 'ABCDE', cmdArgs: ['claude'], autoUpdate: true })
  ok(a.content.includes('thinkpool-pair@latest'),
    `C2 ${plat}: --auto-update launches @latest`)
  ok(a.content.includes('THINKPOOL_PAIR_AUTOUPDATE') === gate,
    `C2 ${plat}: --auto-update self-exit gate ${gate ? 'present' : 'ABSENT'}`)
  // Anti-zombie: @latest resolves MUST revalidate registry metadata, or a restart
  // can re-serve a stale cached @latest (the 0.7.86-while-0.7.87-live incident).
  ok(a.content.includes('--prefer-online'),
    `C2 ${plat}: --auto-update resolves @latest with --prefer-online (no stale cache)`)
}

// ── C4: account-service artifact (room=null) ──────────────────────
// Same gating as a room service, but NO room arg (the bare `thinkpool-pair`
// invocation is what selects the account supervisor) and a single stable
// account label so there's one account service per machine. Checked under
// BOTH postures.
for (const [plat, gate] of Object.entries(gateUnderAutoUpdate)) {
  // Pinned default: no @latest, no gate.
  const d = buildArtifact(plat, { room: null })
  ok(!d.content.includes('thinkpool-pair@latest') && !d.content.includes('THINKPOOL_PAIR_AUTOUPDATE'),
    `C4 ${plat}: account pinned default — no @latest, no self-exit gate`)

  // Opt-in: @latest everywhere, gate launchd/systemd-only.
  const a = buildArtifact(plat, { room: null, autoUpdate: true })
  ok(a.content.includes('THINKPOOL_PAIR_AUTOUPDATE') === gate,
    `C4 ${plat}: account --auto-update gate ${gate ? 'present' : 'ABSENT'}`)
  ok(a.content.includes('thinkpool-pair@latest'),
    `C4 ${plat}: account --auto-update launches @latest`)
  ok(!a.content.includes('ABCDE') && !/thinkpool-pair@latest[^\n]*\b[A-Z]{5}\b/.test(a.content),
    `C4 ${plat}: account command carries NO room arg`)
  ok(a.file.includes('account') || a.content.includes('io.thinkpool.pair.account'),
    `C4 ${plat}: account identity (single service per machine)`)
}
// Windows account mode ignores --supervise (the supervisor takes over argv).
{
  const a = buildArtifact('win32', { room: null })
  ok(!a.content.includes('--supervise'), 'C4 win32: account omits the no-op --supervise')
}

// ── C5: dashboard "Disconnect" must beat the supervisor restart ───
// Under the service tier (AUTOUPDATE=1) a bare exit is respawned ~2s later by
// launchd KeepAlive / systemd Restart=always, so the toggle would no-op. The
// account shutdown handler MUST uninstall the service before stopping. Mirrors
// the per-room session-deleted guard in bridge.mjs. Regression net for the
// 2026-06-17 "toggle doesn't disconnect" bug.
{
  const here = dirname(fileURLToPath(import.meta.url))
  const acct = readFileSync(join(here, 'account.mjs'), 'utf8')
  const roomBridge = readFileSync(join(here, 'bridge.mjs'), 'utf8')
  // 2026-07-09: this check was a FIXED CHARACTER WINDOW after the handler's opening
  // (600, then widened to 1400) and it rotted twice for the same reason — the window
  // is a proxy for "the handler body", and any comment or refactor moves the thing it
  // is looking for. It went red on main a THIRD time when the AUTOUPDATE test moved
  // into a `runsAsService()` helper: the literal now lives 43k chars away, while the
  // guard itself sits at +862, fully intact. Widening to 44000 would just schedule the
  // next rot.
  //
  // So: bound the slice by the handler's OWN terminator (the SIGTERM that ends it),
  // and assert the BEHAVIOUR — uninstall happens, it is gated, and it happens BEFORE
  // the process is signalled. Then assert separately that the gate really does cover
  // AUTOUPDATE. No window, nothing to widen.
  const start = acct.indexOf("event: 'shutdown'")
  const sigterm = acct.indexOf("process.kill(process.pid, 'SIGTERM')", start)
  ok(start > -1 && sigterm > start, 'C5 account shutdown: handler + its SIGTERM terminator are locatable')
  const handler = acct.slice(start, sigterm)      // exactly the body, up to the signal

  ok(/uninstallService/.test(handler),
    'C5 account shutdown: uninstalls the service before stopping')
  ok(/runsAsService\(\)|THINKPOOL_PAIR_AUTOUPDATE === '1'/.test(handler),
    'C5 account shutdown: the uninstall is GATED on running as a service')
  // …and the gate must actually mean "under AUTOUPDATE". `runsAsService` is allowed to
  // be BROADER (it also catches an installed-but-env-less service) — never narrower.
  ok(/const runsAsService = \(\) =>[^\n]*THINKPOOL_PAIR_AUTOUPDATE === '1'/.test(acct),
    'C5 runsAsService() covers THINKPOOL_PAIR_AUTOUPDATE === 1')

  const launcherStart = roomBridge.indexOf('const actions = {')
  const launcherEnd = roomBridge.indexOf('await runLauncher', launcherStart)
  const launcherActions = roomBridge.slice(launcherStart, launcherEnd)
  ok(launcherStart > -1 && launcherEnd > launcherStart &&
     /restartUpdateService:[\s\S]*?process\.platform === 'win32'[\s\S]*?updateService\(room\)[\s\S]*?updateAndConfirmService\(room\)/.test(launcherActions),
    'C5c NPX menu confirms managed restarts and labels Windows as a next-launch update')
  const cliStart = roomBridge.indexOf("if (argv[0] === 'restart-service')")
  const cliEnd = roomBridge.indexOf('// Account mode', cliStart)
  ok(cliStart > -1 && cliEnd > cliStart &&
     /await svc\.updateAndConfirmService\(svcRoom\)/.test(roomBridge.slice(cliStart, cliEnd)),
    'C5d restart-service CLI waits for exact live-runtime confirmation')

  const prepStart = acct.indexOf('async function prepareRequestedUpdate(')
  const restartStart = acct.indexOf("event: 'restart'")
  const restartEnd = acct.indexOf('// Throttled so a realtime reconnect storm', restartStart)
  const restartHandler = acct.slice(prepStart, restartEnd)
  ok(prepStart > -1 && restartStart > prepStart && restartEnd > restartStart &&
     /svc\.stageServiceUpdate\(null\)/.test(restartHandler) &&
     /await prepareRequestedUpdate\(payload\?\.version\)/.test(acct.slice(restartStart, restartEnd)) &&
     !/spawn\(['"]npx['"]/.test(restartHandler),
    'C5b dashboard update stages the atomic runtime without a second npx tree')
  // 2026-12-05: a room's update chip forwards apply-update to the supervisor. It
  // must stage exactly like the dashboard restart; setting applyRequested alone
  // left a pinned service with nothing staged waiting forever.
  ok(/m\.t === 'apply-update'\) \{ void prepareRequestedUpdate\(m\.version\) \}/.test(acct) &&
     /process\.send\(\{ t: 'apply-update', version: target \}\)/.test(roomBridge),
    'C5b room-forwarded update stages through the same path as the dashboard restart')
  const applyStart = acct.indexOf('async function applyIfIdle')
  const applyEnd = acct.indexOf('// ── auto-update', applyStart)
  const applyHandler = acct.slice(applyStart, applyEnd)
  ok(applyStart > -1 && applyEnd > applyStart &&
     /isSafeToRestart/.test(applyHandler) && /applyStagedServiceUpdate/.test(applyHandler),
    'C5b2 dashboard reload crosses the destructive edge only through the between-turn gate')

  // C7: the dashboard cannot distinguish the respawned process from stale
  // presence unless every account-bridge generation announces its own id.
  ok(/const BRIDGE_ID = randomUUID\(\)/.test(acct) &&
     /const full = \{ name: machine, bridgeId: BRIDGE_ID,/.test(acct) && /trackPresence\(publicAccountPresence\(full\)\)/.test(acct),
    'C7 restart presence announces a per-process bridge generation')
}

// ── C3: version comparator (mirrors bridge.mjs isNewer) ───────────
const isNewer = (latest, cur) => {
  const core = (v) => String(v).split('-')[0].split('.').map((n) => parseInt(n, 10) || 0)
  const a = core(latest), b = core(cur)
  for (let i = 0; i < 3; i++) { if ((a[i] || 0) > (b[i] || 0)) return true; if ((a[i] || 0) < (b[i] || 0)) return false }
  return false
}
for (const [l, c, exp] of [
  ['0.6.17', '0.6.16', true],
  ['0.6.16', '0.6.16', false],
  ['0.6.15', '0.6.16', false],            // never downgrade
  ['0.7.0',  '0.6.16', true],
  ['1.0.0',  '0.6.16', true],
  ['0.6.16', '0.6.16-beta.1', false],     // equal core, ignore prerelease
  ['0.6.17-rc.1', '0.6.16', true],
]) ok(isNewer(l, c) === exp, `C3 isNewer(${l}, ${c}) === ${exp}`)

// C6: menu/CLI update primitive resolves the registry version and pins exactly that
// build. Registry failure must not silently restart the old service.
{
  const calls = []
  const updated = updateService(null, {
    active: () => true,
    exec: () => '7.8.9\n',
    install: (...args) => calls.push(args),
  })
  ok(updated && calls.length === 1 && calls[0][2].version === '7.8.9' && calls[0][2].staleProof,
    'C6 update resolves, pins, and stale-proofs the published version')

  let installed = false
  const failed = updateService(null, {
    active: () => true,
    exec: () => { throw new Error('offline') },
    install: () => { installed = true },
  })
  ok(!failed && !installed, 'C6 registry failure leaves the installed service unchanged')

  let provisioned = null
  const staged = stageServiceUpdate(null, {
    active: () => true,
    exec: () => '7.8.9\n',
    provision: (version) => { provisioned = version },
  })
  const stagedCalls = []
  const applied = applyStagedServiceUpdate(null, staged, {
    active: () => true,
    install: (...args) => stagedCalls.push(args),
  })
  ok(staged === '7.8.9' && provisioned === '7.8.9' && applied && stagedCalls[0]?.[2]?.version === '7.8.9',
    'C6c account update stages before the destructive service reload')
}

// C6b: menu/CLI callers must not present a staged launchd handoff as a completed
// update. The handoff status AND the live launchd runtime must independently agree.
{
  const quiet = { write: () => {} }
  const update = (_room, { exec }) => String(exec('npm view thinkpool-pair version')).trim() === '7.8.9'
  let confirmedSnapshot = 0
  let latestConfirmedPid = '0'
  const confirmed = await updateAndConfirmService(null, {
    platform: 'darwin', update, exec: () => '7.8.9\n',
    readStatus: () => ({ ok: true, version: '7.8.9', target: 'io.thinkpool.pair.account' }),
    snapshot: () => ({ version: '7.8.9', pid: (latestConfirmedPid = String(++confirmedSnapshot)) }),
    readReady: () => ({ pid: latestConfirmedPid, version: '7.8.9', bridgeId: 'boot-new', readyAt: 1 }), now: () => 0, stderr: quiet,
  })
  const handoffFailed = await updateAndConfirmService(null, {
    platform: 'darwin', update, exec: () => '7.8.9\n',
    readStatus: () => ({ ok: false, version: '7.8.9', target: 'io.thinkpool.pair.account', error: 'previous service restored' }),
    snapshot: () => ({ version: '7.8.8', pid: '1' }), now: () => 0, stderr: quiet,
  })
  let clock = 0
  const timedOut = await updateAndConfirmService(null, {
    platform: 'darwin', update, exec: () => '7.8.9\n', readStatus: () => null,
    snapshot: () => null, now: () => clock, sleep: async (ms) => { clock += ms },
    timeoutMs: 10, pollMs: 5, stderr: quiet,
  })
  let linuxClock = 0
  const wrongLiveRuntime = await updateAndConfirmService(null, {
    platform: 'linux', update, exec: () => '7.8.9\n',
    readStatus: () => ({ ok: true, version: '7.8.9', target: 'io.thinkpool.pair.account' }),
    snapshot: () => ({ version: '7.8.8', pid: '2' }), readReady: () => null,
    now: () => linuxClock, sleep: async (ms) => { linuxClock += ms },
    timeoutMs: 10, pollMs: 5, stderr: quiet,
  })
  let raceClock = 0
  const sameProcessRace = await updateAndConfirmService(null, {
    platform: 'darwin', update, exec: () => '7.8.9\n',
    readStatus: () => ({ ok: true, version: '7.8.9', target: 'io.thinkpool.pair.account' }),
    snapshot: () => ({ version: '7.8.9', pid: 'unchanged' }),
    readReady: () => ({ pid: 'unchanged', version: '7.8.9', bridgeId: 'boot-same', readyAt: 1 }),
    now: () => raceClock, sleep: async (ms) => { raceClock += ms },
    timeoutMs: 10, pollMs: 5, stderr: quiet,
  })
  ok(confirmed && !handoffFailed && !timedOut && !wrongLiveRuntime && !sameProcessRace,
    'C6b menu confirmation requires matching handoff identity, bounded wait, exact runtime, and a new process generation')
}

// A room child may self-restart only for a Realtime-specific wedge. Full network
// loss preserves local agent processes in place. Active turns get a bounded hold:
// after five minutes the room must recover connectivity and resume from persisted
// state instead of staying unreachable forever.
{
  const brokenSince = 1_000
  ok(realtimeRecoveryDecision({ brokenSince, now: 60_999, httpHealthy: true, activeTurn: false }) === 'wait' &&
     realtimeRecoveryDecision({ brokenSince, now: 61_000, httpHealthy: false, activeTurn: false }) === 'hold-offline' &&
     realtimeRecoveryDecision({ brokenSince, now: 61_000, httpHealthy: true, activeTurn: true }) === 'hold-active' &&
     realtimeRecoveryDecision({ brokenSince, now: 300_999, httpHealthy: true, activeTurn: true }) === 'hold-active' &&
     realtimeRecoveryDecision({ brokenSince, now: 301_000, httpHealthy: true, activeTurn: true }) === 'restart' &&
     realtimeRecoveryDecision({ brokenSince, now: 301_000, httpHealthy: false, activeTurn: true }) === 'hold-offline' &&
     realtimeRecoveryDecision({ brokenSince, now: 61_000, httpHealthy: true, activeTurn: false }) === 'restart',
    'C6e realtime recovery bounds active-turn holds for a proven socket-only wedge')
}

// C6d: first install has the same asynchronous launchd boundary as update. The
// launcher may close only after the handoff receipt and live exact runtime agree.
{
  const quiet = { write: () => {} }
  let installs = 0
  let handoffs = 0
  const prepareAccountHandoff = async () => { handoffs++; return true }
  const installed = await installAndConfirmService(null, [], {
    platform: 'darwin', version: '7.8.9', install: () => { installs++; return true },
    readStatus: () => ({ ok: true, version: '7.8.9', target: 'io.thinkpool.pair.account' }),
    snapshot: () => ({ version: '7.8.9', pid: '101' }),
    readReady: () => ({ pid: 101, version: '7.8.9', bridgeId: 'boot-install', readyAt: 1 }), now: () => 0, stderr: quiet,
  })
  const failed = await installAndConfirmService(null, [], {
    platform: 'darwin', version: '7.8.9', install: () => true,
    readStatus: () => ({ ok: false, version: '7.8.9', target: 'io.thinkpool.pair.account', error: 'runtime exited' }),
    snapshot: () => null, prepareAccountHandoff, now: () => 0, stderr: quiet,
  })
  let clock = 0
  const timedOut = await installAndConfirmService(null, [], {
    platform: 'darwin', version: '7.8.9', install: () => true, readStatus: () => null,
    snapshot: () => null, prepareAccountHandoff, now: () => clock, sleep: async (ms) => { clock += ms },
    timeoutMs: 10, pollMs: 5, stderr: quiet,
  })
  let transientClock = 0
  const transient = await installAndConfirmService(null, [], {
    platform: 'darwin', version: '7.8.9', install: () => true,
    readStatus: () => ({ ok: true, version: '7.8.9', target: 'io.thinkpool.pair.account' }),
    snapshot: () => ({ version: '7.8.9', pid: '202' }), readReady: () => null,
    now: () => transientClock, sleep: async (ms) => { transientClock += ms },
    timeoutMs: 10, pollMs: 5, stderr: quiet,
  })
  ok(installed && installs === 1 && handoffs === 2 && !failed && !timedOut && !transient,
    'C6d install requires matching handoff, exact live runtime, PID-bound readiness, and a bounded wait')
}

// C8: web-triggered updates ride membership-gated private control, are
// acknowledged, and stage the immutable managed runtime. A bare
// shutdown/restart would reload the old pin.
{
  const here = dirname(fileURLToPath(import.meta.url))
  const roomBridge = readFileSync(join(here, 'bridge.mjs'), 'utf8')
  const accountBridge = readFileSync(join(here, 'account.mjs'), 'utf8')
  const updateStart = roomBridge.indexOf("event: 'bridge-update'")
  const updateEnd = roomBridge.indexOf("event: 'providers-list-req'", updateStart)
  const handler = roomBridge.slice(updateStart, updateEnd)
  ok(updateStart > -1 && updateEnd > updateStart &&
     /const controlChannel = supabase\.channel\(`tpcontrol:\$\{room\}`,\s*\{\s*config: \{ private: true/.test(roomBridge) &&
     /attachHostControlHandlers\(controlChannel, requireCurrentFullControl\)/.test(roomBridge) &&
     !/payload\?\.jwt|jwt:/.test(handler) &&
     /bridge-update-res/.test(handler) &&
     /serviceActive\(room\)/.test(handler) &&
     /applyStandaloneManagedUpdate/.test(handler),
    'C8 room update uses private RLS control, acknowledges, and requires a managed service')
  ok(/svc\.updateService\(room\)/.test(roomBridge),
    'C8 room update stages the published immutable runtime before reload')
  const applyStart = accountBridge.indexOf('async function applyIfIdle')
  const applyEnd = accountBridge.indexOf('// ── auto-update', applyStart)
  const applySource = accountBridge.slice(applyStart, applyEnd)
  const checkStart = accountBridge.indexOf('const check = async () =>', applyEnd)
  const checkEnd = accountBridge.indexOf('updateTimers.push', checkStart)
  const checkSource = accountBridge.slice(checkStart, checkEnd)
  ok(applyStart > -1 && /applyStagedServiceUpdate/.test(applySource) &&
     /provisionRuntime\(latest\)/.test(checkSource) && checkSource.indexOf('provisionRuntime(latest)') < checkSource.indexOf('pendingUpdate = latest'),
    'C8 account update provisions before the gated idle-apply reload')
  ok(/await confirmChildrenBetweenTurns\(\)/.test(applySource) &&
     /m\.t === 'restart-probe-result'/.test(accountBridge) &&
     /m\.t === 'restart-probe'/.test(roomBridge) &&
     /between: betweenTurns\(\)/.test(roomBridge),
    'C8 destructive restart edge re-probes every room child between turns')
  const accountRestartStart = accountBridge.indexOf('async function prepareRequestedUpdate(')
  const accountRestartEnd = accountBridge.indexOf('// Throttled so a realtime reconnect storm', accountRestartStart)
  const accountRestart = accountBridge.slice(accountRestartStart, accountRestartEnd)
  ok(/const acctControl = sb\.channel\(`tpacct-control:\$\{session\.user\.id\}`/.test(accountBridge) &&
     /acctControl\.on\('broadcast', \{ event: 'restart'/.test(accountBridge) &&
     !/payload\?\.jwt|jwt:/.test(accountRestart) && /restart-status/.test(accountRestart) &&
     /managed && !staged/.test(accountRestart) && /existing bridge was left running/.test(accountRestart),
    'C8 account restart uses private owner control, acknowledges, and refuses a destructive edge when staging fails')
  ok(/process\.send\(\{ t: 'room-ready'/.test(roomBridge) &&
     /readyRooms: \[\.\.\.readyRooms\]/.test(accountBridge) &&
     /m\.t === 'room-ready'/.test(accountBridge),
    'C8 restart readiness is acknowledged only after each room restores and announces')
}

console.log(failures ? `\nVIOLATED — ${failures} check(s) failed` : '\nHELD — auto-update invariants intact')
process.exit(failures ? 1 : 0)
