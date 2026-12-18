// thinkpool Flow — per-lane preview runtime.
//
// Each Flow lane builds its slice in its own git worktree (flow-worktree.mjs).
// The room UI iframes a LIVE preview of that slice, so the worktree dir needs to be
// reachable over localhost. The MVP artifact is a self-contained index.html (no build
// step), so a static file server is the universal case — Node http + fs + path, no deps
// (this is published as the `thinkpool-pair` npm package; new deps are not on the table).
//
// Spec: docs/specs/2026-06-29-thinkpool-flow.md (Step 3).

import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

// Module-level registry of live previews so cleanup (flow cancel / shutdown) can sweep
// every server without each caller tracking handles. id → { server, url, stop }.
export const previews = new Map()

// Minimal extension → MIME map. Covers the self-contained-app surface + common assets.
// Unknown extensions fall back to application/octet-stream (the browser downloads it).
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ico': 'image/x-icon'
}

function contentType (filePath) {
  return MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream'
}

// Map a request URL path to a real file under `root`, or null if it would escape `root`
// (path traversal). Decode + strip query/hash, normalize, then verify the resolved path
// is still inside root — the relative path between them must not climb out with `..`.
function resolveUnderRoot (root, urlPath) {
  let pathname
  try {
    pathname = decodeURIComponent(new URL(urlPath, 'http://x').pathname)
  } catch {
    return null // malformed percent-encoding
  }
  const resolved = path.resolve(root, '.' + pathname) // leading '.' keeps it relative to root
  const rel = path.relative(root, resolved)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null
  return resolved
}

// Is this path a regular file we can read? (false for dirs / missing / errors)
async function isFile (p) {
  try {
    return (await fsp.stat(p)).isFile()
  } catch {
    return false
  }
}

async function send (res, status, type, body) {
  res.writeHead(status, {
    'Content-Type': type,
    'Access-Control-Allow-Origin': '*' // local preview only; deliberately NO COOP/COEP
  })
  res.end(body)
}

// Build the request handler bound to a worktree dir. Routing:
//   - traversal outside dir       → 403
//   - existing file               → that file
//   - '/' or a directory          → index.html
//   - unknown path                → index.html if present (SPA fallback), else 404
function makeHandler (dir) {
  const indexPath = path.join(dir, 'index.html')
  return async (req, res) => {
    const resolved = resolveUnderRoot(dir, req.url || '/')
    if (resolved === null) return send(res, 403, 'text/plain; charset=utf-8', 'Forbidden')
    const relative = path.relative(dir, resolved)
    if (relative.split(path.sep)[0] === '.thinkpool-design') {
      return send(res, 404, 'text/plain; charset=utf-8', 'Not found')
    }

    // A concrete file hit (and still a real file, not a dir) → serve it.
    if (await isFile(resolved)) {
      try {
        return send(res, 200, contentType(resolved), await fsp.readFile(resolved))
      } catch {
        return send(res, 500, 'text/plain; charset=utf-8', 'Read error')
      }
    }

    // Directory, root, or unknown path → fall back to index.html (SPA-friendly).
    if (await isFile(indexPath)) {
      try {
        return send(res, 200, contentType(indexPath), await fsp.readFile(indexPath))
      } catch {
        return send(res, 500, 'text/plain; charset=utf-8', 'Read error')
      }
    }

    return send(res, 404, 'text/plain; charset=utf-8', 'Not found')
  }
}

// Start a static preview server rooted at `dir`. port 0 → OS assigns a free port; the
// actual bound port is read back from server.address(). Resolves once listening.
// Returns { url, port, stop } — stop() is idempotent and async-safe.
export function startPreview ({ dir, port = 0, host = '127.0.0.1', id } = {}) {
  if (!dir) throw new Error('startPreview: dir is required')

  const server = http.createServer(makeHandler(dir))

  // Browser preconnects and unfinished requests can keep server.close pending
  // indefinitely. An explicit preview stop owns these read-only connections.
  const sockets = new Set()
  let stopping = null
  server.on('connection', socket => {
    if (stopping) { socket.destroy(); return }
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  const stop = () => {
    if (stopping) return stopping
    if (id !== undefined) previews.delete(id)
    stopping = new Promise((resolve) => {
      server.close(() => resolve())
      for (const socket of sockets) socket.destroy()
    })
    return stopping
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.removeListener('error', reject)
      const bound = server.address().port
      const url = `http://${host}:${bound}/`
      const handle = { server, url, stop, dir }
      if (id !== undefined) previews.set(id, handle)
      resolve({ url, port: bound, stop })
    })
  })
}

// Stop + deregister every live preview. Best-effort; awaits all closes.
export async function stopAllPreviews () {
  const handles = [...previews.values()]
  previews.clear()
  await Promise.all(handles.map((h) => h.stop()))
}
