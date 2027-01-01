import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DESIGN_SOURCE_MAP_FROZEN_SUFFIX,
  DESIGN_SOURCE_MAP_RELATIVE,
  DESIGN_SOURCE_MAP_VERSION,
  MAX_DESIGN_SOURCE_ENTRIES,
  MAX_DESIGN_SOURCE_MAP_BYTES,
} from './design-source-contract.mjs'

const MAX_SOURCE_BYTES = 2 * 1024 * 1024
const MAX_INTENT = 2_000
const MAX_TEXT = 4_000
const MAX_BATCH_EDITS = 8
const GENERATED_SOURCE_PARTS = new Set(['dist', 'build', '.next', '.git', 'coverage', 'node_modules'])

const clean = (value, max) => String(value ?? '').replace(/\0/g, '').trim().slice(0, max)
const isInside = (parent, child) => {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

// Keep recovery metadata alongside persisted sessions, outside OS temporary cleanup.
export function durableDesignOutbox(room, stateRoot = process.env.TP_PAIR_ROOT || path.join(os.homedir(), '.thinkpool-pair')) {
  if (!/^[a-zA-Z0-9_-]+$/.test(room || '')) throw new TypeError('invalid Design room')
  return path.join(stateRoot, 'design', room)
}

// Upgrade surviving legacy artifacts without reposting cards or moving canonical
// authored source. Never follow symlinks or overwrite a newer durable manifest.
export function migrateDesignOutbox(legacy, durable) {
  if (!fs.existsSync(legacy)) return
  const oldRoot = fs.realpathSync(legacy)
  fs.mkdirSync(durable, { recursive: true, mode: 0o700 })
  const newRoot = fs.realpathSync(durable)
  if (oldRoot === newRoot) return
  const remap = value => {
    if (typeof value !== 'string' || !path.isAbsolute(value)) return value
    // macOS exposes its temporary directory through /var -> /private/var.
    const base = isInside(oldRoot, value) ? oldRoot : path.resolve(legacy)
    if (!isInside(base, value)) return value
    return path.join(newRoot, path.relative(base, value))
  }
  let remaining = 2000
  const visit = (from, to, depth = 0) => {
    if (depth > 5) return
    for (const item of fs.readdirSync(from, { withFileTypes: true })) {
      if (--remaining < 0) return
      const input = path.join(from, item.name), output = path.join(to, item.name)
      if (item.isSymbolicLink()) continue
      const existing = fs.existsSync(output) ? fs.lstatSync(output) : null
      if (existing && (!item.isDirectory() || !existing.isDirectory() || existing.isSymbolicLink())) continue
      if (item.isDirectory()) {
        fs.mkdirSync(output, { recursive: true, mode: 0o700 })
        visit(input, output, depth + 1)
      } else if (item.isFile() && fs.statSync(input).size <= MAX_SOURCE_BYTES) {
        const staged = `${output}.migrate-${process.pid}.tmp`
        try {
          if (item.name.endsWith('.json') && !item.name.endsWith('.receipt.json')) {
            const manifest = JSON.parse(fs.readFileSync(input, 'utf8'))
            for (const key of ['snapshot', 'desktop', 'mobile']) manifest[key] = remap(manifest[key])
            fs.writeFileSync(staged, JSON.stringify(manifest), { mode: 0o600 })
          } else fs.copyFileSync(input, staged)
          fs.renameSync(staged, output)
        } catch { /* malformed or interrupted migration can be retried next boot */ }
        finally { fs.rmSync(staged, { force: true }) }
      }
    }
  }
  visit(oldRoot, newRoot)
}

// supabase-js does not copy the Auth session into an already-created Realtime
// client. Private tpdesign:* joins therefore need the bridge owner's JWT pinned
// explicitly, both at boot and whenever the account supervisor rotates it.
export async function syncRealtimeAuth(client, accessToken, fallbackToken = null) {
  const token = accessToken || fallbackToken
  if (!token || typeof client?.realtime?.setAuth !== 'function') return false
  try {
    await client.realtime.setAuth(token)
    return true
  } catch {
    return false
  }
}

export function sourceRevision(source) {
  return crypto.createHash('sha256').update(String(source)).digest('hex').slice(0, 24)
}

// Build output is disposable: lanes routinely delete or rebuild it, and the card
// is delivered, reopened, and restored long after the capture. Check containment
// without requiring the folder to still exist. Resolving the nearest surviving
// ancestor keeps a symlink from pointing the preview root outside the workspace.
function containedPreviewRoot(root, previewRoot) {
  const target = path.resolve(root, previewRoot)
  if (!isInside(root, target)) return null
  for (let existing = target; ; existing = path.dirname(existing)) {
    try { return isInside(root, fs.realpathSync(existing)) ? target : null }
    catch { if (existing === root) return null }
  }
}

// The map is trusted from exactly two places: the lane's private outbox, where
// preview_capture freezes it beside the snapshot, or its fixed location in the
// build output (manifests written before the map was frozen).
export function resolveDesignSourceMap(file, previewRoot, workspaceRoot, box = null) {
  if (!file || !previewRoot || !workspaceRoot) return null
  let sourceMapPath, root, raw, parsed
  try {
    sourceMapPath = fs.realpathSync(file)
    root = fs.realpathSync(workspaceRoot)
    const stat = fs.statSync(sourceMapPath)
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_DESIGN_SOURCE_MAP_BYTES) return null
    const frozen = !!box && sourceMapPath.endsWith(DESIGN_SOURCE_MAP_FROZEN_SUFFIX) && isInside(fs.realpathSync(box), sourceMapPath)
    if (!frozen) {
      const builtRoot = fs.realpathSync(previewRoot)
      const expected = fs.realpathSync(path.join(builtRoot, DESIGN_SOURCE_MAP_RELATIVE))
      if (sourceMapPath !== expected || !isInside(root, builtRoot) || !isInside(builtRoot, sourceMapPath)) return null
    }
    raw = fs.readFileSync(sourceMapPath, 'utf8')
    parsed = JSON.parse(raw)
  } catch { return null }
  if (parsed?.version !== DESIGN_SOURCE_MAP_VERSION || !parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) return null
  const rows = Object.entries(parsed.entries)
  if (rows.length > MAX_DESIGN_SOURCE_ENTRIES) return null

  const files = new Map()
  const entries = new Map()
  for (const [sourceId, value] of rows) {
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(sourceId) || !value || typeof value !== 'object') return null
    const relative = clean(value.file, 700)
    if (!relative || path.isAbsolute(relative) || relative.split(/[\\/]/).some((part) => part === '..' || GENERATED_SOURCE_PARTS.has(part))) return null
    let sourcePath = files.get(relative)
    if (!sourcePath) {
      try {
        sourcePath = fs.realpathSync(path.resolve(root, relative))
        const stat = fs.statSync(sourcePath)
        if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES || !isInside(root, sourcePath)) return null
      } catch (error) {
        // One file deleted since the capture must not take the whole card down.
        // Its elements lose their identity and fail closed as stale on their own.
        if (error?.code === 'ENOENT') continue
        return null
      }
      files.set(relative, sourcePath)
    }
    const start = Number(value.start)
    const end = Number(value.end)
    const line = Number(value.line)
    const column = Number(value.column)
    const tag = clean(value.tag, 40).toLowerCase()
    const fileHash = clean(value.fileHash, 64).toLowerCase()
    if (![start, end, line, column].every(Number.isSafeInteger) || start < 0 || end <= start || line < 1 || column < 0) return null
    if (!/^[a-z][a-z0-9:-]*$/.test(tag) || !/^[a-f0-9]{24}$/.test(fileHash)) return null
    entries.set(sourceId, { sourceId, file: relative.split(path.sep).join('/'), sourcePath, start, end, line, column, tag, fileHash })
  }
  return { path: sourceMapPath, revision: sourceRevision(raw), buildId: clean(parsed.buildId, 80), entries }
}

export function resolveDesignSource(file, workspaceRoot) {
  if (!file || !workspaceRoot) return null
  let sourcePath, root
  try {
    sourcePath = fs.realpathSync(file)
    root = fs.realpathSync(workspaceRoot)
    const stat = fs.statSync(sourcePath)
    if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) return null
  } catch { return null }
  const rel = path.relative(root, sourcePath)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || path.extname(sourcePath).toLowerCase() !== '.html') return null
  // Generated bundles are evidence, not editable source. The agent may only receive
  // an exact authored HTML artifact; it must never be pointed at dist output.
  if (rel.split(path.sep).some((part) => ['dist', 'build', '.next', '.git', 'coverage', 'node_modules'].includes(part))) return null
  const source = fs.readFileSync(sourcePath, 'utf8')
  const revision = sourceRevision(source)
  const previewId = crypto.createHash('sha256')
    .update(`${sourcePath}\0${revision}`)
    .digest('base64url').slice(0, 32)
  return { previewId, revision, sourcePath, workspaceRoot: root, source }
}

export function resolvePreviewDesignSource(manifest, workspaceRoot, box) {
  if (!manifest || manifest.sourceKind !== 'preview' || !manifest.snapshot || !workspaceRoot || !box) return null
  let sourcePath, root, outbox
  try {
    sourcePath = fs.realpathSync(manifest.snapshot)
    root = fs.realpathSync(workspaceRoot)
    outbox = fs.realpathSync(box)
    const stat = fs.statSync(sourcePath)
    if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) return null
  } catch { return null }
  const rel = path.relative(outbox, sourcePath)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || path.extname(sourcePath).toLowerCase() !== '.html') return null
  const route = clean(manifest.route || '/', 500)
  const previewRoot = clean(manifest.previewRoot || 'dist', 500)
  const captureKey = clean(manifest.captureKey, 1000)
  if (!route.startsWith('/') || !captureKey || captureKey !== JSON.stringify([previewRoot, route])) return null
  const source = fs.readFileSync(sourcePath, 'utf8')
  const builtRoot = containedPreviewRoot(root, previewRoot)
  if (!builtRoot) return null
  const sourceMap = manifest.sourceMap ? resolveDesignSourceMap(manifest.sourceMap, builtRoot, root, outbox) : null
  const revision = sourceRevision(sourceMap ? `${source}\0${sourceMap.revision}` : source)
  const previewId = crypto.createHash('sha256')
    .update(`${root}\0${captureKey}\0${revision}`)
    .digest('base64url').slice(0, 32)
  return {
    sourceKind: 'preview', previewId, revision, sourcePath, workspaceRoot: root, source, outbox,
    route, previewRoot, captureKey, sourceMap, sourceMapPath: sourceMap?.path || null,
    sourceMapDeclared: !!manifest.sourceMap,
  }
}

// Older lane worktrees predate the explicit `source` manifest field and emit the
// authored mockup path as `html` only. Preserve the explicit field when present;
// otherwise let the same containment/generated-output checks decide whether the
// HTML path is canonical editable source or view-only render evidence.
export function resolveManifestDesignSource(manifest, workspaceRoot, { box } = {}) {
  if (!manifest || typeof manifest !== 'object') return null
  if (manifest.sourceKind === 'preview') return resolvePreviewDesignSource(manifest, workspaceRoot, box)
  return resolveDesignSource(manifest.source || manifest.html, workspaceRoot)
}

// Why a card would arrive without Edit in Design, in words the producing lane can
// act on. Null means it is editable. Never include host paths: receipts are read
// back into lane output.
export function designSourceIssue(manifest, workspaceRoot, { box } = {}) {
  if (resolveManifestDesignSource(manifest, workspaceRoot, { box })) return null
  if (manifest?.sourceKind === 'preview') return 'the captured page or its preview root could not be verified inside this lane workspace'
  const file = manifest?.source || manifest?.html
  let sourcePath, root, stat
  try { root = fs.realpathSync(workspaceRoot) } catch { return 'this lane workspace no longer exists' }
  try { sourcePath = fs.realpathSync(file); stat = fs.statSync(sourcePath) } catch { return 'the HTML source file no longer exists' }
  if (!isInside(root, sourcePath)) return 'the HTML source is outside this lane workspace'
  if (!stat.isFile() || path.extname(sourcePath).toLowerCase() !== '.html') return 'the source is not an .html file'
  if (stat.size > MAX_SOURCE_BYTES) return 'the HTML source is larger than 2 MB'
  return 'the HTML source is inside a generated folder such as dist or build'
}

// Authored mockups keep two representations: the canonical workspace source the
// producing lane edits, and a settled inert DOM snapshot the Design viewer shows.
// Snapshot paths are accepted only from this lane's private outbox so a crafted
// manifest cannot upload an arbitrary host file as room-visible HTML.
export function resolveManifestDisplaySource(manifest, record, { box } = {}) {
  if (!record) return null
  if (record.sourceKind === 'preview' || !manifest?.snapshot) return record.source
  let snapshotPath, outbox
  try {
    snapshotPath = fs.realpathSync(manifest.snapshot)
    outbox = fs.realpathSync(box)
    const stat = fs.statSync(snapshotPath)
    if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) return null
  } catch { return null }
  const rel = path.relative(outbox, snapshotPath)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || path.extname(snapshotPath).toLowerCase() !== '.html') return null
  return fs.readFileSync(snapshotPath, 'utf8')
}

export function refreshDesignSource(record) {
  if (!record) return null
  if (record.sourceKind !== 'preview') return resolveDesignSource(record.sourcePath, record.workspaceRoot)
  return resolvePreviewDesignSource({
    sourceKind: 'preview', snapshot: record.sourcePath, route: record.route,
    previewRoot: record.previewRoot, captureKey: record.captureKey, sourceMap: record.sourceMapPath,
  }, record.workspaceRoot, record.outbox)
}

// Design provenance is intentionally host-only, but it must survive a bridge
// restart. Rebuild the in-memory registry from manifests already written by the
// trusted lane render workflow; do not re-upload or re-broadcast old cards.
export function restoreDesignSources(box, workspaceRoot, term, limit = 100) {
  if (!box || !workspaceRoot || !term) return []
  let files
  try {
    files = fs.readdirSync(box, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json') && !entry.name.endsWith('.receipt.json'))
      .map((entry) => {
        const file = path.join(box, entry.name)
        return { file, mtimeMs: fs.statSync(file).mtimeMs }
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, Math.max(0, limit))
  } catch { return [] }
  const restored = []
  for (const { file } of files) {
    try {
      const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
      const record = resolveManifestDesignSource(manifest, workspaceRoot, { box })
      if (!record) continue
      Object.assign(record, {
        term,
        slug: String(manifest.slug || ''),
        title: String(manifest.title || manifest.slug || ''),
        desktop: manifest.desktop || null,
        mobile: manifest.mobile || null,
      })
      const backupPath = path.join(box, '.design-revisions', `${record.revision}.html`)
      if (fs.existsSync(backupPath)) record.backupPath = backupPath
      restored.push(record)
    } catch { /* stale or malformed manifests are ignored */ }
  }
  return restored
}

function safeTarget(value) {
  if (!value || typeof value !== 'object') return null
  const rect = value.rect && typeof value.rect === 'object' ? {
    x: Number(value.rect.x) || 0,
    y: Number(value.rect.y) || 0,
    width: Math.max(0, Number(value.rect.width) || 0),
    height: Math.max(0, Number(value.rect.height) || 0),
  } : null
  return {
    selector: clean(value.selector, 600),
    xpath: clean(value.xpath, 600),
    tag: clean(value.tag, 40).toLowerCase(),
    role: clean(value.role, 80),
    name: clean(value.name, 240),
    text: clean(value.text, MAX_TEXT),
    canEditText: value.canEditText === true,
    canReplaceImage: value.canReplaceImage === true,
    nodeKey: clean(value.nodeKey, 80),
    parentNodeKey: clean(value.parentNodeKey, 80),
    sourceId: clean(value.sourceId, 80),
    parentSourceId: clean(value.parentSourceId, 80),
    rect,
  }
}

export function resolveRequestSourceIdentity(record, target) {
  if (!target?.sourceId) return { ok: true, identity: null }
  const entry = record?.sourceMap?.entries?.get(target.sourceId)
  if (!entry) return { ok: false, error: record?.sourceMapDeclared ? 'stale-source-identity' : 'source-identity-unavailable' }
  if (target.tag && entry.tag !== target.tag) return { ok: false, error: 'source-identity-mismatch' }
  let source
  try { source = fs.readFileSync(entry.sourcePath, 'utf8') } catch { return { ok: false, error: 'stale-source-identity' } }
  if (sourceRevision(source) !== entry.fileHash) return { ok: false, error: 'stale-source-identity' }
  return {
    ok: true,
    identity: {
      sourceId: entry.sourceId,
      file: entry.file,
      start: entry.start,
      end: entry.end,
      line: entry.line,
      column: entry.column,
      tag: entry.tag,
      fileHash: entry.fileHash,
    },
  }
}

function safeMovement(value) {
  if (!value || typeof value !== 'object') return null
  const fromIndex = Number(value.fromIndex)
  const toIndex = Number(value.toIndex)
  if (![fromIndex, toIndex].every(Number.isSafeInteger) || fromIndex < 0 || toIndex < 0 || fromIndex > 499 || toIndex > 499) return null
  return { fromIndex, toIndex }
}

function safeAsset(value, room) {
  if (!value || typeof value !== 'object') return null
  const asset = {
    path: clean(value.path, 700),
    name: clean(value.name, 240),
    mediaType: clean(value.mediaType, 120).toLowerCase(),
    size: Number(value.size),
  }
  const prefix = room ? `code/${String(room).toUpperCase()}/design-drafts/` : 'code/'
  if (!asset.path.startsWith(prefix) || asset.path.split('/').includes('..') || !asset.mediaType.startsWith('image/')) return null
  if (!Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > 10 * 1024 * 1024) return null
  return asset
}

export function validateDesignRequest(payload, registry, room = '') {
  if (!payload || typeof payload !== 'object') return { ok: false, error: 'invalid-request' }
  const previewId = clean(payload.previewId, 64)
  const record = registry.get(previewId)
  if (!record) return { ok: false, error: 'preview-unavailable' }
  if (clean(payload.revision, 64) !== record.revision) return { ok: false, error: 'stale-preview' }
  const target = safeTarget(payload.target)
  if (!target?.selector && !target?.xpath) return { ok: false, error: 'select-an-element' }
  const mode = ['text', 'prompt', 'move', 'image'].includes(payload.mode) ? payload.mode : null
  if (!mode) return { ok: false, error: 'invalid-mode' }
  const intent = clean(payload.intent, mode === 'text' ? MAX_TEXT : MAX_INTENT)
  if (['text', 'prompt'].includes(mode) && !intent) return { ok: false, error: mode === 'text' ? 'enter-text' : 'describe-change' }
  if (mode === 'text' && !target.canEditText) return { ok: false, error: 'text-edit-not-safe' }
  const movement = mode === 'move' ? safeMovement(payload.movement) : null
  if (mode === 'move' && (!movement || movement.fromIndex === movement.toIndex)) return { ok: false, error: 'invalid-move' }
  const asset = mode === 'image' ? safeAsset(payload.asset, room) : null
  if (mode === 'image' && (!target.canReplaceImage || !asset)) return { ok: false, error: 'invalid-image' }
  const source = resolveRequestSourceIdentity(record, target)
  if (!source.ok) return source
  return {
    ok: true,
    record,
    request: {
      previewId, revision: record.revision, mode, intent, target, movement, asset,
      sourceIdentity: source.identity, cid: clean(payload.cid, 80),
    },
  }
}

export function validateDesignBatchRequest(payload, registry, room = '') {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.edits)) return validateDesignRequest(payload, registry, room)
  if (payload.edits.length < 1 || payload.edits.length > MAX_BATCH_EDITS) return { ok: false, error: 'invalid-batch' }
  const previewId = clean(payload.previewId, 64)
  const revision = clean(payload.revision, 64)
  const cid = clean(payload.cid, 80)
  const edits = []
  const targets = new Set()
  let record = null
  for (let index = 0; index < payload.edits.length; index++) {
    const verdict = validateDesignRequest({ ...payload.edits[index], previewId, revision, cid }, registry, room)
    if (!verdict.ok) return { ...verdict, editIndex: index }
    const targetKey = verdict.request.target.sourceId || verdict.request.target.nodeKey || verdict.request.target.selector || verdict.request.target.xpath
    if (targets.has(targetKey)) return { ok: false, error: 'duplicate-target', editIndex: index }
    targets.add(targetKey)
    record = verdict.record
    edits.push(verdict.request)
  }
  return { ok: true, record, request: { previewId, revision: record.revision, mode: 'batch', edits, cid } }
}

export async function deleteDesignAssetDraft({ webBase, token, room, path: assetPath, fetcher = fetch }) {
  if (!webBase || !token || !room || !assetPath) return false
  const response = await fetcher(`${String(webBase).replace(/\/$/, '')}/api/code-design-draft`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ code: room, path: assetPath }),
  }).catch(() => null)
  return !!response?.ok
}

export async function materializeDesignAsset({ webBase, token, room, asset, requestId, cleanup = true, fetcher = fetch }) {
  if (!webBase || !token || !room || !asset?.path || !requestId) return null
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
  const signed = await fetcher(`${String(webBase).replace(/\/$/, '')}/api/code-attachment-url`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ code: room, path: asset.path }),
  })
  if (!signed.ok) return null
  const { url } = await signed.json()
  if (!url) return null
  const response = await fetcher(url)
  if (!response.ok) return null
  const data = Buffer.from(await response.arrayBuffer())
  if (!data.length || data.length > 10 * 1024 * 1024) return null
  const ext = path.extname(asset.name).replace(/[^.a-zA-Z0-9]/g, '').slice(0, 9) || '.img'
  const dir = path.join(os.tmpdir(), 'thinkpool-design-assets')
  const file = path.join(dir, `${clean(requestId, 80)}${ext}`)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(file, data)
  if (cleanup) await deleteDesignAssetDraft({ webBase, token, room, path: asset.path, fetcher })
  return file
}

function designAction(request) {
  if (request.mode === 'text') return `Replace only this element's visible text with:\n${request.intent}`
  if (request.mode === 'move') return `Move only this selected element within its current direct parent, from sibling position ${request.movement.fromIndex + 1} to ${request.movement.toIndex + 1}. Preserve the parent, responsive behavior, semantics, and every other sibling.`
  if (request.mode === 'image') return `Replace only this selected image's content with the uploaded image at this bridge-local temporary path:\n${request.asset.localPath}\nCopy it into an appropriate durable project asset location. Preserve the existing image frame, dimensions, border radius, object-fit behavior, responsive rules, and surrounding layout.`
  return `Apply this visual change to only the selected element unless the instruction explicitly requires its immediate context:\n${request.intent}`
}

function selectedElementBlock(request) {
  const identity = request.sourceIdentity
    ? `\n\nBridge-verified application source:\n${JSON.stringify(request.sourceIdentity, null, 2)}`
    : '\n\nApplication source identity: unavailable — selector/XPath fallback only.'
  return `Selected element:\n${JSON.stringify(request.target, null, 2)}${identity}`
}

const designModeLabel = (mode) => ({ text: 'Text', prompt: 'Prompt', move: 'Move', image: 'Image' })[mode] || 'Edit'

function visibleDesignAction(request) {
  if (request.mode === 'text') return `Replacement text:\n${clean(request.intent, MAX_TEXT)}`
  if (request.mode === 'prompt') return `Instruction:\n${clean(request.intent, MAX_INTENT)}`
  if (request.mode === 'move') return `Move from position ${request.movement.fromIndex + 1} to position ${request.movement.toIndex + 1}.`
  if (request.mode === 'image') return `Replacement image: ${clean(request.asset?.name || 'uploaded image', 240)}`
  return ''
}

// Complete, room-safe transcript text for the visible Design dispatch. Keep the
// user instructions and order; omit host-only paths and locator packets.
export function designTranscript(request, { restore = false } = {}) {
  if (restore) return 'thinkpool Design · restore the previous verified revision'
  const edits = request?.mode === 'batch' ? request.edits : [request]
  const valid = Array.isArray(edits) ? edits.filter(Boolean).slice(0, MAX_BATCH_EDITS) : []
  const heading = request?.mode === 'batch'
    ? `thinkpool Design · ${valid.length} pooled edit${valid.length === 1 ? '' : 's'}`
    : 'thinkpool Design · 1 edit'
  const details = valid.map((edit, index) => {
    const target = clean(edit.target?.name || edit.target?.tag || 'element', 240)
    return `${index + 1}. ${designModeLabel(edit.mode)} · ${target}\n${visibleDesignAction(edit)}`
  })
  return [heading, ...details].join('\n\n')
}

export function designPrompt({ record, request, by, restore = false, priorRecord = null }) {
  const batch = request.mode === 'batch' ? request.edits : null
  const work = restore
    ? `Restore only the immediately previous Design Mode change by comparing the current artifact with this bridge-created verified backup: ${priorRecord?.backupPath || '(backup unavailable)'}. Do not overwrite unrelated changes.`
    : batch
      ? batch.map((edit, index) => `Edit ${index + 1} of ${batch.length} · ${edit.mode}\n${selectedElementBlock(edit)}\n\n${designAction(edit)}`).join('\n\n---\n\n')
      : `${selectedElementBlock(request)}\n\n${designAction(request)}`
  if (record.sourceKind === 'preview') {
    return `A room member used thinkpool Design Mode on a rendered application preview. This is an authorized source edit in your current workspace.\n\nRendered snapshot (read-only evidence): ${record.sourcePath}\nApplication workspace: ${record.workspaceRoot}\nPreview root: ${record.previewRoot}\nPreview route: ${record.route}\nExpected snapshot revision: ${record.revision}\nRequested by: ${clean(by || 'A room member', 120)}\nOperation: ${batch ? `${batch.length} queued edits in one batch` : request.mode}\n\n${work}\n\nRules:\n- Re-read the rendered snapshot and confirm the selected element still matches before editing.\n- Do not edit the snapshot. For an edit with bridge-verified application source, start at that exact relative file and range. For a selector/XPath fallback, locate the represented element in application source and do not call the match exact.\n- Before editing a bridge-verified target, confirm the current source still hashes to the supplied fileHash. If it does not, stop and request a fresh capture/reselection.\n- If fallback selector, text, or surrounding structure does not identify one application source location unambiguously, stop without editing and explain that the person must reselect it.\n${batch ? '- Apply the queued edits in order in one source pass, then build and capture once after the full batch.' : '- Apply only the requested change, then build and capture once.'}\n- Preserve the product page faithfully: keep its real copy, structure, fonts, assets, spacing, responsive behavior, and unrelated source unchanged.\n- Run the project build, then use preview_start with root ${record.previewRoot} and preview_capture with path ${record.route}, both viewports, and title ${JSON.stringify(record.title || record.slug || 'Design preview')}. The bridge correlates that capture to this request.\n- Do not claim the edit is verified until the room receives the new desktop and mobile capture.\n- If the build or capture fails, report the failure instead of substituting a screenshot-only result.`
  }
  return `A room member used thinkpool Design Mode on the artifact below. This is an authorized source edit in your current workspace.\n\nArtifact source: ${record.sourcePath}\nWorkspace: ${record.workspaceRoot}\nExpected source revision: ${record.revision}\nRequested by: ${clean(by || 'A room member', 120)}\nOperation: ${restore ? 'restore the immediately previous verified Design Mode revision' : batch ? `${batch.length} queued edits in one batch` : request.mode}\n\n${work}\n\nRules:\n- Re-read the exact artifact source and confirm its revision/content still matches every selected element before editing.\n${batch ? '- Apply the queued edits in order in one source pass, then render once after the full batch.' : '- Apply only the requested change, then render the result once.'}\n- Edit the canonical source above; do not search for or edit a different plausible file.\n- Preserve the represented product page faithfully: keep its real copy, structure, fonts, assets, spacing, and responsive behavior except for the selected edits. Never replace it with generic mockup content.\n- Preserve unrelated content and styling.\n- Use the existing mockup render workflow to produce both desktop and mobile captures after the edit. Run it with TP_DESIGN_REQUEST_ID=${request.cid} and TP_DESIGN_PARENT_REVISION=${record.revision} in the command environment so the proof correlates to this request.\n- Do not claim this is live until both captures succeed and the room receives the manifest.\n- If any target is stale or ambiguous, stop without editing and explain that the person must reselect it.`
}
