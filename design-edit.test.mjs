import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { deleteDesignAssetDraft, designPrompt, designSourceIssue, designTranscript, materializeDesignAsset, refreshDesignSource, resolveDesignSource, resolveDesignSourceMap, resolveManifestDesignSource, resolveManifestDisplaySource, resolvePreviewDesignSource, resolveRequestSourceIdentity, restoreDesignSources, sourceRevision, syncRealtimeAuth, validateDesignBatchRequest, validateDesignRequest } from './design-edit.mjs'

test('realtime auth is pinned to the owner token and falls back safely', async () => {
  const seen = []
  const client = { realtime: { setAuth: async (token) => { seen.push(token) } } }
  assert.equal(await syncRealtimeAuth(client, 'owner-jwt', 'anon-key'), true)
  assert.deepEqual(seen, ['owner-jwt'])
  assert.equal(await syncRealtimeAuth(client, null, 'anon-key'), true)
  assert.deepEqual(seen, ['owner-jwt', 'anon-key'])
  assert.equal(await syncRealtimeAuth({}, 'owner-jwt'), false)
  assert.equal(await syncRealtimeAuth({ realtime: { setAuth: async () => { throw new Error('socket closed') } } }, 'owner-jwt'), false)
})

test('bridge authenticates realtime before private design channel and on token rotation', () => {
  const bridge = fs.readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
  const bootAuth = bridge.indexOf('await syncRealtimeAuth(supabase, codeAuthToken, SUPABASE_ANON)')
  const designChannel = bridge.indexOf('const designChannel = supabase.channel(`tpdesign:${room}`')
  assert.ok(bootAuth >= 0 && bootAuth < designChannel)
  assert.match(bridge, /m\.t === 'token'[\s\S]{0,240}syncRealtimeAuth\(supabase, codeAuthToken, SUPABASE_ANON\)/)
  assert.match(bridge, /restoreDesignSources\(mockupOutbox, cwd \|\| process\.cwd\(\), id\)/)
})

test('Design dispatch opens a stamped turn before publishing its visible prompt', () => {
  const bridge = fs.readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
  const pumpStart = bridge.indexOf('function pumpDesign(term)')
  const pumpEnd = bridge.indexOf('// Push one manifest file into the room', pumpStart)
  const pump = bridge.slice(pumpStart, pumpEnd)
  const sendAt = pump.indexOf('lane.session.sendTurn(designPrompt(')
  const beginAt = pump.indexOf('if (accepted) beginStructuredTurn(lane)', sendAt)
  const logAt = pump.indexOf('pushLog(lane, visible)', beginAt)
  const announceAt = pump.indexOf('announce()', logAt)
  assert.ok(sendAt >= 0 && beginAt > sendAt && logAt > beginAt && announceAt > logAt,
    'accepted Design work must open/stamp/announce its turn before clients wait for model output')
  assert.match(pump, /if \(!accepted\)[\s\S]{0,320}kind: 'error'/,
    'rejected Design work must publish a terminal boundary instead of stranding Thinking')
})

test('trusted design provenance restores from lane manifests without reposting', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-design-restore-'))
  const box = path.join(root, 'outbox')
  fs.mkdirSync(box)
  const source = path.join(root, 'landing.html')
  fs.writeFileSync(source, '<h1>thinkpool Design</h1>')
  fs.writeFileSync(path.join(box, 'landing.json'), JSON.stringify({ slug: 'landing', title: 'Landing', source }))
  fs.writeFileSync(path.join(box, 'landing.receipt.json'), JSON.stringify({ ok: true }))
  fs.writeFileSync(path.join(box, 'malformed.json'), '{')
  const records = restoreDesignSources(box, root, 'term-1')
  assert.equal(records.length, 1)
  assert.equal(records[0].term, 'term-1')
  assert.equal(records[0].title, 'Landing')
  assert.equal(records[0].sourcePath, fs.realpathSync(source))
})

test('legacy trusted manifests use contained authored html as Design source', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-design-legacy-'))
  const source = path.join(root, 'landing.html')
  const generated = path.join(root, 'dist', 'index.html')
  fs.mkdirSync(path.dirname(generated))
  fs.writeFileSync(source, '<h1>Editable</h1>')
  fs.writeFileSync(generated, '<h1>Generated</h1>')

  assert.equal(resolveManifestDesignSource({ html: source }, root)?.sourcePath, fs.realpathSync(source))
  assert.equal(resolveManifestDesignSource({ html: generated }, root), null)
  assert.equal(resolveManifestDesignSource({ source: '/etc/hosts', html: source }, root), null)
})

test('legacy html-only provenance survives restart restoration', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-design-legacy-restore-'))
  const box = path.join(root, 'outbox')
  const source = path.join(root, 'landing.html')
  fs.mkdirSync(box)
  fs.writeFileSync(source, '<h1>Editable after restart</h1>')
  fs.writeFileSync(path.join(box, 'landing.json'), JSON.stringify({ slug: 'landing', title: 'Landing', html: source }))

  const records = restoreDesignSources(box, root, 'term-legacy')
  assert.equal(records.length, 1)
  assert.equal(records[0].sourcePath, fs.realpathSync(source))
})

test('authored mockups display the settled DOM while retaining canonical source provenance', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-design-rendered-'))
  const box = path.join(root, 'outbox')
  fs.mkdirSync(box)
  const source = path.join(root, 'rows.html')
  const snapshot = path.join(box, 'rows--source.html')
  fs.writeFileSync(source, '<h1>Rows</h1><div id="grid"></div><script>grid.innerHTML = cardMarkup</script>')
  fs.writeFileSync(snapshot, '<!doctype html><h1>Rows</h1><div id="grid"><article>Card 1</article><article>Card 2</article></div>')

  const manifest = { source, snapshot }
  const record = resolveManifestDesignSource(manifest, root, { box })
  assert.match(record.source, /cardMarkup/)
  assert.match(resolveManifestDisplaySource(manifest, record, { box }), /Card 2/)
  assert.doesNotMatch(resolveManifestDisplaySource(manifest, record, { box }), /cardMarkup/)
  assert.equal(resolveManifestDisplaySource({ ...manifest, snapshot: source }, record, { box }), null)
  assert.equal(resolveManifestDisplaySource({ source }, record, { box }), record.source, 'legacy authored cards keep their existing fallback')
  fs.rmSync(root, { recursive: true, force: true })
})

test('design source stays inside workspace and excludes generated output', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-design-'))
  fs.writeFileSync(path.join(root, 'mockup.html'), '<h1>Hello</h1>')
  fs.mkdirSync(path.join(root, 'dist'))
  fs.writeFileSync(path.join(root, 'dist', 'index.html'), '<h1>Built</h1>')
  assert.ok(resolveDesignSource(path.join(root, 'mockup.html'), root)?.previewId)
  assert.equal(resolveDesignSource(path.join(root, 'dist', 'index.html'), root), null)
  assert.equal(resolveDesignSource('/etc/hosts', root), null)
})

test('rendered preview snapshots become trusted Design sources without treating build output as canonical source', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-preview-design-'))
  const box = path.join(root, 'outbox')
  const dist = path.join(root, 'dist')
  fs.mkdirSync(box)
  fs.mkdirSync(dist)
  const snapshot = path.join(box, 'settings--source.html')
  fs.writeFileSync(snapshot, '<!doctype html><h1>Settings</h1>')
  const manifest = {
    sourceKind: 'preview', snapshot, previewRoot: 'dist', route: '/settings?tab=team',
    captureKey: '["dist","/settings?tab=team"]',
  }
  const record = resolvePreviewDesignSource(manifest, root, box)
  assert.equal(record?.sourceKind, 'preview')
  assert.equal(record?.workspaceRoot, fs.realpathSync(root))
  assert.equal(record?.sourcePath, fs.realpathSync(snapshot))
  assert.equal(record?.captureKey, manifest.captureKey)
  assert.equal(refreshDesignSource(record)?.revision, record.revision)
  assert.equal(resolveManifestDesignSource(manifest, root, { box })?.previewId, record.previewId)
  assert.equal(resolvePreviewDesignSource({ ...manifest, snapshot: path.join(root, 'outside.html') }, root, box), null)
  fs.rmSync(root, { recursive: true, force: true })
})

test('preview source identities stay host-only, contained, and file-hash fresh', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-preview-source-map-'))
  const box = path.join(root, 'outbox')
  const dist = path.join(root, 'dist')
  const mapDir = path.join(dist, '.thinkpool-design')
  const appDir = path.join(root, 'src')
  fs.mkdirSync(box)
  fs.mkdirSync(mapDir, { recursive: true })
  fs.mkdirSync(appDir)
  const app = path.join(appDir, 'Settings.jsx')
  const appSource = 'export const Settings = () => <h1>Settings</h1>\n'
  fs.writeFileSync(app, appSource)
  const sourceId = 'source_node_123'
  const sourceMapPath = path.join(mapDir, 'source-map.json')
  fs.writeFileSync(sourceMapPath, JSON.stringify({
    version: 1,
    buildId: 'build-1',
    entries: {
      [sourceId]: {
        file: 'src/Settings.jsx', start: 30, end: 47, line: 1, column: 30,
        tag: 'h1', fileHash: sourceRevision(appSource),
      },
    },
  }))
  const snapshot = path.join(box, 'settings--source.html')
  fs.writeFileSync(snapshot, `<!doctype html><h1 data-tp-source="${sourceId}">Settings</h1>`)
  const manifest = {
    sourceKind: 'preview', snapshot, sourceMap: sourceMapPath, previewRoot: 'dist', route: '/settings',
    captureKey: '["dist","/settings"]',
  }
  const record = resolvePreviewDesignSource(manifest, root, box)
  assert.equal(record?.sourceMap?.entries.size, 1)
  assert.equal(record?.sourceMapPath, fs.realpathSync(sourceMapPath))
  const identity = resolveRequestSourceIdentity(record, { sourceId, tag: 'h1' })
  assert.equal(identity.ok, true)
  assert.equal(identity.identity.file, 'src/Settings.jsx')

  const registry = new Map([[record.previewId, record]])
  const request = validateDesignRequest({
    previewId: record.previewId, revision: record.revision, mode: 'text', intent: 'Account',
    target: { selector: 'h1', sourceId, tag: 'h1', canEditText: true },
  }, registry)
  assert.equal(request.ok, true)
  const prompt = designPrompt({ record, request: request.request, by: 'Conrad' })
  assert.match(prompt, /Bridge-verified application source/)
  assert.match(prompt, /src\/Settings\.jsx/)
  assert.match(prompt, /fileHash/)
  assert.doesNotMatch(designTranscript(request.request), /Settings\.jsx|fileHash|source_node/)

  assert.equal(resolveRequestSourceIdentity(record, { sourceId, tag: 'p' }).error, 'source-identity-mismatch')
  fs.writeFileSync(app, `${appSource}// changed\n`)
  assert.equal(resolveRequestSourceIdentity(record, { sourceId, tag: 'h1' }).error, 'stale-source-identity')

  const outside = path.join(root, 'outside-map.json')
  fs.writeFileSync(outside, fs.readFileSync(sourceMapPath))
  assert.equal(resolveDesignSourceMap(outside, dist, root), null)
  const alternate = path.join(dist, 'alternate-map.json')
  fs.writeFileSync(alternate, fs.readFileSync(sourceMapPath))
  assert.equal(resolveDesignSourceMap(alternate, dist, root), null)
  fs.rmSync(root, { recursive: true, force: true })
})

test('preview elements without source identity keep the honest selector fallback', () => {
  const record = {
    sourceKind: 'preview', previewId: 'p', revision: 'r', sourcePath: '/tmp/snapshot.html',
    workspaceRoot: '/tmp', previewRoot: 'dist', route: '/', sourceMap: null, sourceMapDeclared: false,
  }
  const registry = new Map([['p', record]])
  const verdict = validateDesignRequest({
    previewId: 'p', revision: 'r', mode: 'prompt', intent: 'Make this calmer',
    target: { selector: 'main > section', tag: 'section' },
  }, registry)
  assert.equal(verdict.ok, true)
  assert.equal(verdict.request.sourceIdentity, null)
  assert.match(designPrompt({ record, request: verdict.request, by: 'Max' }), /selector\/XPath fallback only/)
})

test('request is revision locked and target bounded', () => {
  const record = { previewId: 'p', revision: 'r', sourcePath: '/tmp/a.html', workspaceRoot: '/tmp' }
  const registry = new Map([['p', record]])
  const good = validateDesignRequest({ previewId: 'p', revision: 'r', mode: 'text', intent: 'New', target: { selector: 'h1', canEditText: true } }, registry)
  assert.equal(good.ok, true)
  assert.equal(validateDesignRequest({ previewId: 'p', revision: 'old', mode: 'text', intent: 'New', target: { selector: 'h1', canEditText: true } }, registry).error, 'stale-preview')
  assert.equal(validateDesignRequest({ previewId: 'p', revision: 'r', mode: 'text', intent: 'New', target: { selector: 'div', canEditText: false } }, registry).error, 'text-edit-not-safe')
  assert.match(designPrompt({ record, request: good.request, by: 'Max' }), /canonical source/)
  assert.match(designPrompt({ record, request: { ...good.request, mode: 'restore' }, by: 'Max', restore: true, priorRecord: { backupPath: '/tmp/verified.html' } }), /verified\.html/)
})

test('rendered preview Design prompts edit the application and require a correlated recapture', () => {
  const record = {
    sourceKind: 'preview', sourcePath: '/tmp/outbox/settings.html', workspaceRoot: '/workspace/app',
    previewRoot: 'dist', route: '/settings', revision: 'abc123', title: 'Settings',
  }
  const prompt = designPrompt({
    record,
    request: { mode: 'text', intent: 'New title', target: { selector: 'h1', text: 'Old title' }, cid: 'request-1' },
    by: 'Maks',
  })
  assert.match(prompt, /Rendered snapshot \(read-only evidence\)/)
  assert.match(prompt, /Do not edit the snapshot/)
  assert.match(prompt, /preview_start with root dist/)
  assert.match(prompt, /preview_capture with path \/settings/)
  assert.doesNotMatch(prompt, /Edit the canonical source above/)
})

test('move and image requests stay structured and room scoped', () => {
  const record = { previewId: 'p', revision: 'r', sourcePath: '/tmp/a.html', workspaceRoot: '/tmp' }
  const registry = new Map([['p', record]])
  const move = validateDesignRequest({
    previewId: 'p', revision: 'r', mode: 'move', movement: { fromIndex: 2, toIndex: 0 },
    target: { selector: '.actions > button:nth-of-type(3)', nodeKey: '12' },
  }, registry, 'ABCD12')
  assert.equal(move.ok, true)
  assert.match(designPrompt({ record, request: move.request, by: 'Max' }), /sibling position 3 to 1/)

  const image = validateDesignRequest({
    previewId: 'p', revision: 'r', mode: 'image',
    target: { selector: 'img.hero', canReplaceImage: true },
    asset: { path: 'code/ABCD12/design-drafts/hero.png', name: 'hero.png', mediaType: 'image/png', size: 1024 },
  }, registry, 'ABCD12')
  assert.equal(image.ok, true)
  image.request.asset.localPath = '/tmp/design/hero.png'
  assert.match(designPrompt({ record, request: image.request, by: 'Max' }), /Preserve the existing image frame/)
  assert.equal(validateDesignRequest({
    previewId: 'p', revision: 'r', mode: 'image',
    target: { selector: 'img.hero', canReplaceImage: true },
    asset: { path: 'code/OTHER/design-drafts/hero.png', name: 'hero.png', mediaType: 'image/png', size: 1024 },
  }, registry, 'ABCD12').error, 'invalid-image')
})

test('queued Design edits validate as one ordered agent batch', () => {
  const record = { previewId: 'p', revision: 'r', sourcePath: '/tmp/a.html', workspaceRoot: '/tmp' }
  const registry = new Map([['p', record]])
  const verdict = validateDesignBatchRequest({
    previewId: 'p', revision: 'r', cid: 'batch-1', edits: [
      { mode: 'text', intent: 'Build together', target: { selector: 'h1', canEditText: true, name: 'Hero title' } },
      { mode: 'move', movement: { fromIndex: 1, toIndex: 0 }, target: { selector: '.actions > button:nth-of-type(2)', name: 'Start free' } },
    ],
  }, registry)
  assert.equal(verdict.ok, true)
  assert.equal(verdict.request.mode, 'batch')
  assert.equal(verdict.request.edits.length, 2)
  const prompt = designPrompt({ record, request: verdict.request, by: 'Max' })
  assert.match(prompt, /2 queued edits in one batch/)
  assert.match(prompt, /Edit 1 of 2/)
  assert.match(prompt, /render once after the full batch/)
  assert.match(prompt, /Preserve the represented product page faithfully/)
  assert.match(prompt, /Never replace it with generic mockup content/)
  const transcript = designTranscript(verdict.request)
  assert.match(transcript, /thinkpool Design · 2 pooled edits/)
  assert.match(transcript, /1\. Text · Hero title\nReplacement text:\nBuild together/)
  assert.match(transcript, /2\. Move · Start free\nMove from position 2 to position 1\./)
  assert.doesNotMatch(transcript, /\/tmp\/a\.html|nth-of-type|selector/)

  const invalid = validateDesignBatchRequest({
    previewId: 'p', revision: 'r', edits: [
      { mode: 'text', intent: 'Valid', target: { selector: 'h1', canEditText: true } },
      { mode: 'text', intent: '', target: { selector: 'p', canEditText: true } },
    ],
  }, registry)
  assert.equal(invalid.ok, false)
  assert.equal(invalid.editIndex, 1)
  assert.equal(invalid.error, 'enter-text')
  const duplicate = validateDesignBatchRequest({
    previewId: 'p', revision: 'r', edits: [
      { mode: 'text', intent: 'First', target: { selector: 'h1', canEditText: true } },
      { mode: 'prompt', intent: 'Second', target: { selector: 'h1' } },
    ],
  }, registry)
  assert.equal(duplicate.error, 'duplicate-target')
  assert.equal(duplicate.editIndex, 1)
  assert.equal(validateDesignBatchRequest({ previewId: 'p', revision: 'r', edits: Array(9).fill({ mode: 'prompt', intent: 'Change', target: { selector: 'p' } }) }, registry).error, 'invalid-batch')
})

test('applied image drafts materialize locally and leave private storage', async () => {
  const calls = []
  const fetcher = async (url, options = {}) => {
    calls.push({ url, options })
    if (url.endsWith('/api/code-attachment-url')) return { ok: true, json: async () => ({ url: 'https://signed.example/image' }) }
    if (url === 'https://signed.example/image') return { ok: true, arrayBuffer: async () => Buffer.from('image-bytes') }
    if (url.endsWith('/api/code-design-draft')) return { ok: true }
    return { ok: false }
  }
  const asset = { path: 'code/ABCD12/design-drafts/hero.png', name: 'hero.png' }
  const file = await materializeDesignAsset({ webBase: 'https://thinkpool.io', token: 'owner-jwt', room: 'ABCD12', asset, requestId: `materialize-${Date.now()}`, fetcher })
  assert.equal(fs.readFileSync(file, 'utf8'), 'image-bytes')
  assert.equal(calls[0].options.headers.Authorization, 'Bearer owner-jwt')
  assert.equal(calls.at(-1).options.method, 'DELETE')
})

test('batch image drafts can be materialized before coordinated cleanup', async () => {
  const calls = []
  const fetcher = async (url, options = {}) => {
    calls.push({ url, options })
    if (url.endsWith('/api/code-attachment-url')) return { ok: true, json: async () => ({ url: 'https://signed.example/image' }) }
    if (url === 'https://signed.example/image') return { ok: true, arrayBuffer: async () => Buffer.from('image-bytes') }
    if (url.endsWith('/api/code-design-draft')) return { ok: true }
    return { ok: false }
  }
  const asset = { path: 'code/ABCD12/design-drafts/hero.png', name: 'hero.png' }
  await materializeDesignAsset({ webBase: 'https://thinkpool.io', token: 'owner-jwt', room: 'ABCD12', asset, requestId: `batch-${Date.now()}`, cleanup: false, fetcher })
  assert.equal(calls.some((call) => call.options.method === 'DELETE'), false)
  assert.equal(await deleteDesignAssetDraft({ webBase: 'https://thinkpool.io', token: 'owner-jwt', room: 'ABCD12', path: asset.path, fetcher }), true)
  assert.equal(calls.at(-1).options.method, 'DELETE')
})

test('legacy Design outbox migration survives tmp cleanup with stable identity and containment', async () => {
  const { durableDesignOutbox, migrateDesignOutbox } = await import('./design-edit.mjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-durable-design-'))
  try {
    const legacy = path.join(root, 'temporary', 'ROOM', 'sessions', 'term')
    const durable = path.join(durableDesignOutbox('ROOM', path.join(root, 'state')), 'sessions', 'term')
    fs.mkdirSync(legacy, { recursive: true })
    const source = path.join(root, 'page.html')
    fs.writeFileSync(source, '<h1>Applied edits</h1>')
    fs.writeFileSync(path.join(legacy, 'snapshot.html'), '<h1>Applied edits</h1>')
    fs.writeFileSync(path.join(legacy, 'page.json'), JSON.stringify({ slug: 'page', source, snapshot: path.join(legacy, 'snapshot.html') }))
    fs.symlinkSync(source, path.join(legacy, 'escape.html'))
    const before = restoreDesignSources(legacy, root, 'term')[0]
    migrateDesignOutbox(legacy, durable)
    fs.rmSync(path.join(root, 'temporary'), { recursive: true })
    const after = restoreDesignSources(durable, root, 'term')[0]
    assert.equal(after.previewId, before.previewId)
    assert.equal(after.revision, before.revision)
    assert.equal(after.source, '<h1>Applied edits</h1>')
    const manifest = JSON.parse(fs.readFileSync(path.join(durable, 'page.json')))
    assert.equal(resolveManifestDisplaySource(manifest, after, { box: durable }), after.source)
    assert.equal(fs.existsSync(path.join(durable, 'escape.html')), false)
    fs.writeFileSync(path.join(durable, 'bad.json'), JSON.stringify({ source: '/etc/hosts' }))
    assert.equal(restoreDesignSources(durable, root, 'term').length, 1)
    assert.throws(() => durableDesignOutbox('../escape', root))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('preview snapshots and revision backups survive migration and restore in a new process', async () => {
  const { migrateDesignOutbox } = await import('./design-edit.mjs')
  const { spawnSync } = await import('node:child_process')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-preview-recovery-'))
  try {
    const legacy = path.join(root, 'tmp'), box = path.join(root, 'state')
    fs.mkdirSync(legacy); fs.mkdirSync(path.join(root, 'dist'))
    const snapshot = path.join(legacy, 'preview.html')
    fs.writeFileSync(snapshot, '<main>Verified application preview</main>')
    const manifest = { sourceKind: 'preview', snapshot, route: '/settings', previewRoot: 'dist', captureKey: JSON.stringify(['dist', '/settings']) }
    fs.writeFileSync(path.join(legacy, 'preview.json'), JSON.stringify(manifest))
    const before = restoreDesignSources(legacy, root, 'producer')[0]
    fs.mkdirSync(path.join(legacy, '.design-revisions'))
    fs.writeFileSync(path.join(legacy, '.design-revisions', `${before.revision}.html`), before.source)
    migrateDesignOutbox(legacy, box)
    migrateDesignOutbox(legacy, box)
    fs.rmSync(legacy, { recursive: true })
    const script = `import { restoreDesignSources } from ${JSON.stringify(new URL('./design-edit.mjs', import.meta.url).href)}; console.log(JSON.stringify(restoreDesignSources(${JSON.stringify(box)}, ${JSON.stringify(root)}, 'producer')))`
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    const [after] = JSON.parse(result.stdout)
    assert.equal(after.previewId, before.previewId)
    assert.equal(after.source, before.source)
    assert.ok(fs.existsSync(after.backupPath))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('a missing build folder is fine, but a preview root can never leave the workspace', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-preview-root-'))
  try {
    const root = path.join(base, 'workspace'), box = path.join(base, 'outbox'), elsewhere = path.join(base, 'elsewhere')
    for (const dir of [root, box, path.join(elsewhere, 'dist')]) fs.mkdirSync(dir, { recursive: true })
    const snapshot = path.join(box, 'page--source.html')
    fs.writeFileSync(snapshot, '<h1>Page</h1>')
    const resolve = (previewRoot) => resolvePreviewDesignSource({
      sourceKind: 'preview', snapshot, route: '/', previewRoot, captureKey: JSON.stringify([previewRoot, '/']),
    }, root, box)
    assert.ok(resolve('dist'))
    assert.ok(resolve('packages/web/dist'))
    assert.equal(resolve('../elsewhere/dist'), null)
    assert.equal(resolve('../elsewhere/gone'), null)
    fs.symlinkSync(elsewhere, path.join(root, 'linked'))
    assert.equal(resolve('linked/dist'), null)
    assert.equal(resolve('linked/gone'), null, 'a missing folder behind an escaping symlink is still refused')
  } finally { fs.rmSync(base, { recursive: true, force: true }) }
})

test('a frozen source map is trusted only from this lane outbox under its reserved name', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-frozen-map-'))
  try {
    const box = path.join(root, 'outbox'), other = path.join(root, 'other')
    fs.mkdirSync(box); fs.mkdirSync(other)
    const write = (file) => { fs.writeFileSync(file, '{"version":1,"entries":{}}'); return file }
    const dist = path.join(root, 'dist')
    assert.ok(resolveDesignSourceMap(write(path.join(box, 'page--source-map.txt')), dist, root, box))
    assert.equal(resolveDesignSourceMap(write(path.join(box, 'page.txt')), dist, root, box), null)
    assert.equal(resolveDesignSourceMap(write(path.join(other, 'page--source-map.txt')), dist, root, box), null)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('view-only cards carry a plain reason without host paths', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-view-only-'))
  try {
    const root = path.join(base, 'workspace'), box = path.join(base, 'outbox')
    for (const dir of [box, path.join(root, 'dist')]) fs.mkdirSync(dir, { recursive: true })
    const write = (file) => { fs.writeFileSync(file, '<h1>Page</h1>'); return file }
    const issue = (source) => designSourceIssue({ source, html: source }, root, { box })
    assert.equal(issue(write(path.join(root, 'page.html'))), null)
    const reasons = [
      [issue(write(path.join(base, 'page.html'))), /outside this lane workspace/],
      [issue(path.join(root, 'gone.html')), /no longer exists/],
      [issue(write(path.join(root, 'dist', 'page.html'))), /generated folder/],
      [issue(write(path.join(root, 'page.txt'))), /not an \.html file/],
      [designSourceIssue({ sourceKind: 'preview' }, root, { box }), /could not be verified/],
    ]
    for (const [reason, expected] of reasons) {
      assert.match(reason, expected)
      assert.ok(!reason.includes(base))
    }
  } finally { fs.rmSync(base, { recursive: true, force: true }) }
})
