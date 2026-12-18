#!/usr/bin/env node
// Release gate: install the exact publish tarball into a clean directory and
// validate its complete runtime graph rather than trusting the source checkout.
import { spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { THINKPOOL_PROMPT_BUNDLE as SOURCE_PROMPT_BUNDLE } from './thinkpool-room-prompt.mjs'
import { buildPackage } from './build-package.mjs'
import { assertExactRuntimeDependencies, runtimeDependencySpecs } from './runtime-dependency-contract.mjs'

const BRIDGE = dirname(fileURLToPath(import.meta.url))
const sandbox = mkdtempSync(join(os.tmpdir(), 'thinkpool-pair-packed-'))
const packDir = join(sandbox, 'pack')
const installDir = join(sandbox, 'install')
const stageDir = join(sandbox, 'stage')

function run(command, args, cwd, { env = process.env } = {}) {
  const r = spawnSync(command, args, { cwd, env, encoding: 'utf8', stdio: 'pipe' })
  if (r.status !== 0) throw new Error(`${command} ${args.join(' ')} exited ${r.status}\n${r.stdout || ''}${r.stderr || ''}`)
  return r.stdout || ''
}

function installedSdkVersion(require) {
  let dir = dirname(require.resolve('@anthropic-ai/claude-agent-sdk'))
  for (let i = 0; i < 8; i++) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      if (pkg.name === '@anthropic-ai/claude-agent-sdk') return pkg.version
    } catch { /* keep walking */ }
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  throw new Error('could not locate installed SDK package.json from its entrypoint')
}

function assertInstalledRuntimeDependencies(pkg) {
  const mismatches = []
  for (const [name, expected] of Object.entries(runtimeDependencySpecs(pkg))) {
    let actual = null
    try {
      actual = JSON.parse(readFileSync(join(installDir, 'node_modules', ...name.split('/'), 'package.json'), 'utf8')).version
    } catch { /* reported below as missing */ }
    if (actual !== expected) mismatches.push(`${name}: expected ${expected}, installed ${actual || '<missing>'}`)
  }
  if (mismatches.length) throw new Error(`clean install dependency drift:\n${mismatches.join('\n')}`)
}

try {
  mkdirSync(packDir, { recursive: true })
  const sourcePackage = JSON.parse(readFileSync(join(BRIDGE, 'package.json'), 'utf8'))
  assertExactRuntimeDependencies(sourcePackage)
  console.log(`PACKED DEPENDENCIES: ${Object.keys(runtimeDependencySpecs(sourcePackage)).length} exact versions`)
  const built = await buildPackage(stageDir)
  console.log(`PACKED BUILD: ${built.manifest.minifiedModules} modules at ${(built.ratio * 100).toFixed(1)}% of source bytes`)
  const pack = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', packDir], stageDir))
  if (!pack[0]?.filename) throw new Error('npm pack returned no tarball filename')
  const tarball = join(packDir, pack[0].filename)
  run('npm', ['install', '--no-audit', '--no-fund', '--prefix', installDir, tarball], BRIDGE)

  const installed = join(installDir, 'node_modules', 'thinkpool-pair')
  if (!existsSync(join(installed, 'bridge.mjs'))) throw new Error('installed tarball has no bridge.mjs')
  const installedPackage = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'))
  assertExactRuntimeDependencies(installedPackage)
  assertInstalledRuntimeDependencies(installedPackage)
  const req = createRequire(join(installed, 'sdk-smoke.mjs'))
  const sdkVersion = installedSdkVersion(req)
  if (!existsSync(req.resolve('codebase-memory-mcp/bin.js'))) {
    throw new Error('packed install cannot resolve the structural engine launcher')
  }
  console.log(`PACKED SDK: ${sdkVersion}`)
  const installedPrompt = await import(pathToFileURL(join(installed, 'thinkpool-room-prompt.mjs')).href)
  if (installedPrompt.THINKPOOL_PROMPT_BUNDLE?.hash !== SOURCE_PROMPT_BUNDLE.hash) {
    throw new Error(`packed prompt bundle mismatch: source ${SOURCE_PROMPT_BUNDLE.hash}, installed ${installedPrompt.THINKPOOL_PROMPT_BUNDLE?.hash || '<missing>'}`)
  }
  console.log(`PACKED PROMPT BUNDLE: v${SOURCE_PROMPT_BUNDLE.version} ${SOURCE_PROMPT_BUNDLE.hash.slice(0, 12)}`)

  // Tests are release-only tooling, not package payload. Copy only test entrypoints
  // beside the installed artifact so their relative imports exercise tarball files.
  for (const name of readdirSync(BRIDGE)) {
    if (/^(?:test-.*|.*\.test)\.(?:mjs|js)$/.test(name)) copyFileSync(join(BRIDGE, name), join(installed, name))
  }
  copyFileSync(join(BRIDGE, 'runtime-dependency-contract.mjs'), join(installed, 'runtime-dependency-contract.mjs'))
  mkdirSync(join(installed, 'test-fixtures'), { recursive: true })
  copyFileSync(join(BRIDGE, 'test-fixtures', 'sdk-smoke-fail.mjs'), join(installed, 'test-fixtures', 'sdk-smoke-fail.mjs'))
  cpSync(join(BRIDGE, 'fixtures'), join(installed, 'fixtures'), { recursive: true })
  // Contracts assert a bridge/client wire invariant and import their
  // client half by a path relative to bridge/. Supply that test fixture tree;
  // all bridge modules and dependencies remain the installed tarball's.
  const sourceRoot = dirname(BRIDGE)
  const harnessRoot = dirname(installed)
  for (const relative of [
    'src/pages/code/seqDedup.js',
    'src/pages/code/pane.jsx',
    'src/pages/code/room.jsx',
  ]) {
    const target = join(harnessRoot, relative)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(sourceRoot, relative), target)
  }
  // Scheduled-run tests verify the shipped bridge wiring against the exact
  // live-schema migrations. The migrations are deployment inputs, not runtime
  // package files, so copy them beside the isolated test harness just like the
  // client-side contract fixtures above.
  for (const relative of [
    'supabase/migrations/20260725230000_bound_code_scheduled_runs.sql',
    'supabase/migrations/20260725233000_scope_code_scheduled_run_expiry.sql',
    'supabase/migrations/20260725234500_scope_due_code_schedules.sql',
    'supabase/migrations/20260831130000_update_code_schedules.sql',
  ]) {
    const target = join(harnessRoot, relative)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(sourceRoot, relative), target)
  }
  copyFileSync(join(BRIDGE, 'run-tests.mjs'), join(installed, 'run-tests.mjs'))

  const smoke = run(process.execPath, ['sdk-smoke.mjs'], installed).trim()
  if (!/^SMOKE:PASS:/.test(smoke)) throw new Error(`packed SDK smoke failed: ${smoke}`)
  console.log(smoke)
  const testEnv = { ...process.env }
  delete testEnv.TP_SCHEDULED_RUNS_ENABLED
  testEnv.TP_PACKED_ARTIFACT = '1'
  run(process.execPath, ['run-tests.mjs'], installed, { env: testEnv })
  console.log(`PACKED ARTIFACT: PASS (SDK ${sdkVersion}; minified behavioral suite)`)
} catch (error) {
  console.error(`PACKED ARTIFACT: FAIL\n${error.message || error}`)
  process.exitCode = 1
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}
