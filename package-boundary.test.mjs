import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'

test('the packed bridge imports lifecycle code without reaching outside the tarball', async () => {
  const out = mkdtempSync(join(tmpdir(), 'thinkpool-pair-pack-'))
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const builder = join(here, 'build-package.mjs')
    let packageRoot = here

    // In a source checkout, packing raw bridge modules must fail and the test
    // builds the protected staging artifact. Inside the already-packed artifact
    // harness the builder is intentionally absent, so repack the verified
    // minified directory directly.
    if (existsSync(builder)) {
      const raw = spawnSync('npm', ['pack', '--dry-run', '--json'], { cwd: here, encoding: 'utf8' })
      assert.notEqual(raw.status, 0, 'raw bridge source unexpectedly passed npm pack')
      assert.match(`${raw.stdout}${raw.stderr}`, /raw bridge source cannot be packed or published/)

      packageRoot = join(out, 'stage')
      const built = spawnSync(process.execPath, [builder, packageRoot], { cwd: here, encoding: 'utf8' })
      assert.equal(built.status, 0, `${built.stdout}${built.stderr}`)
    }

    const packOut = join(out, 'pack')
    mkdirSync(packOut, { recursive: true })
    const packed = spawnSync('npm', ['pack', '--json', '--pack-destination', packOut], { cwd: packageRoot, encoding: 'utf8' })
    assert.equal(packed.status, 0, packed.stderr)
    const filename = JSON.parse(packed.stdout)[0].filename
    const extracted = spawnSync('tar', ['-xzf', join(packOut, filename), '-C', out], { encoding: 'utf8' })
    assert.equal(extracted.status, 0, extracted.stderr)
    const pkg = JSON.parse(readFileSync(join(out, 'package', 'package.json'), 'utf8'))
    const manifest = JSON.parse(readFileSync(join(out, 'package', 'publish-manifest.json'), 'utf8'))
    // Open source since 2026-12-18 (Apache-2.0, mirrored to UseThinkPool/thinkpool-pair).
    assert.equal(pkg.license, 'Apache-2.0')
    assert.equal(pkg.repository?.url, 'git+https://github.com/UseThinkPool/thinkpool-pair.git')
    assert.ok(pkg.files.includes('LICENSE'))
    assert.ok(pkg.files.includes('NOTICE'))
    assert.match(readFileSync(join(out, 'package', 'LICENSE'), 'utf8'), /Apache License\s+Version 2\.0/)
    assert.match(readFileSync(join(out, 'package', 'NOTICE'), 'utf8'), /Copyright 2026 Thinkpool, UAB/)
    assert.equal(
      readFileSync(join(out, 'package', 'LICENSE'), 'utf8'),
      readFileSync(new URL('./LICENSE', import.meta.url), 'utf8'),
    )
    assert.deepEqual(pkg.thinkpoolArtifact, { format: 1, kind: 'minified', manifest: 'publish-manifest.json' })
    assert.equal(pkg.devDependencies, undefined)
    assert.equal(pkg.scripts.release, undefined)
    assert.ok(pkg.files.includes('publish-guard.mjs'))
    assert.ok(pkg.files.includes('publish-manifest.json'))
    assert.ok(manifest.minifiedModules > 100)
    assert.ok(manifest.artifactModuleBytes < manifest.sourceModuleBytes * 0.7)
    assert.ok(pkg.files.includes('lane-lifecycle.mjs'))
    assert.ok(pkg.files.includes('pair-control-authority.mjs'))
    assert.ok(pkg.files.includes('scheduled-runs.mjs'))
    assert.ok(pkg.files.includes('code-automations.mjs'))
    assert.ok(pkg.files.includes('scheduled-run-admission.mjs'))
    assert.ok(pkg.files.includes('pair-bus.mjs'))
    assert.ok(pkg.files.includes('direct-pair-room.mjs'))
    assert.ok(pkg.files.includes('thinkpool-prompt-contracts.mjs'))
    assert.ok(pkg.files.includes('thinkpool-capabilities.json'))
    assert.ok(pkg.files.includes('room-file-delivery.mjs'))
    assert.ok(pkg.files.includes('command-catalog.mjs'))
    assert.ok(pkg.files.includes('claude-command-catalog.mjs'))
    assert.ok(pkg.files.includes('codex-commands.mjs'))
    assert.ok(pkg.files.includes('edit-diff.mjs'))
    assert.ok(pkg.files.includes('host-memory.mjs'))
    assert.ok(pkg.files.includes('keep-awake.mjs'))
    assert.ok(pkg.files.includes('replay-transport.mjs'))
    assert.ok(pkg.files.includes('evidence-compact.mjs'))
    assert.ok(pkg.files.includes('scope-evidence.mjs'))
    assert.ok(pkg.files.includes('past-work-search.mjs'))
    assert.ok(pkg.files.includes('voice-briefs.mjs'))
    assert.ok(pkg.files.includes('realtime-auth.mjs'))
    assert.ok(pkg.files.includes('terminal-close-auth.mjs'))
    assert.equal(pkg.dependencies['@supabase/supabase-js'], '2.112.2')
    const lifecycle = await import(pathToFileURL(join(out, 'package', 'lane-lifecycle.mjs')).href)
    assert.equal(lifecycle.LIFECYCLE_STATE.WORKING, 'Working')
    const prompt = await import(pathToFileURL(join(out, 'package', 'thinkpool-room-prompt.mjs')).href)
    assert.match(prompt.THINKPOOL_PROMPT_BUNDLE.hash, /^[a-f0-9]{64}$/)
    const fileDelivery = await import(pathToFileURL(join(out, 'package', 'room-file-delivery.mjs')).href)
    assert.equal(typeof fileDelivery.uploadRoomFile, 'function')
    const schedules = await import(pathToFileURL(join(out, 'package', 'scheduled-runs.mjs')).href)
    assert.equal(schedules.scheduledRunsEnabled('1'), true)
    assert.equal(schedules.scheduledRunsEnabled('0'), false)
    const admission = await import(pathToFileURL(join(out, 'package', 'scheduled-run-admission.mjs')).href)
    assert.equal(typeof admission.acquireScheduledRunAdmission, 'function')
    const scope = await import(pathToFileURL(join(out, 'package', 'scope-evidence.mjs')).href)
    assert.equal(scope.classifyFlowScope({ declared: ['src/**'], changed: ['src/app.js'] }).held, true)
    const search = await import(pathToFileURL(join(out, 'package', 'past-work-search.mjs')).href)
    assert.equal(typeof search.searchPastWork, 'function')
    const jev = await import(pathToFileURL(join(out, 'package', 'jev-search.mjs')).href)
    const jevLocal = await jev.searchPastWorkWithJev([], 'synthetic query', { room: 'TEST1234', config: { rooms: [] } })
    assert.equal(jevLocal.mode, 'local')
    assert.deepEqual(jevLocal.results, [])
    const voiceBriefs = await import(pathToFileURL(join(out, 'package', 'voice-briefs.mjs')).href)
    assert.equal(typeof voiceBriefs.selectVoiceBriefRuntime, 'function')

    const bridge = readFileSync(join(out, 'package', 'bridge.mjs'), 'utf8')
    assert.ok(bridge.split('\n').length <= 3, 'published bridge entrypoint is not minified')
    assert.doesNotMatch(bridge, /thinkpool-pair — share your local Claude/)
    assert.equal(existsSync(join(out, 'package', 'bridge.mjs.map')), false)

    const guard = spawnSync(process.execPath, ['publish-guard.mjs'], { cwd: join(out, 'package'), encoding: 'utf8' })
    assert.equal(guard.status, 0, `${guard.stdout}${guard.stderr}`)
    appendFileSync(join(out, 'package', 'lane-lifecycle.mjs'), '\n// tampered\n')
    const tampered = spawnSync(process.execPath, ['publish-guard.mjs'], { cwd: join(out, 'package'), encoding: 'utf8' })
    assert.notEqual(tampered.status, 0)
    assert.match(`${tampered.stdout}${tampered.stderr}`, /manifest hash mismatch: lane-lifecycle\.mjs/)
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})
