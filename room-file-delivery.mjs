import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

export const ROOM_FILE_DELIVERY_TOOL = 'attach_file'
export const ROOM_FILE_MAX_BYTES = 25 * 1024 * 1024

const MEDIA_TYPES = Object.freeze({
  '.csv': 'text/csv',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.gif': 'image/gif',
  '.html': 'text/html',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.json': 'application/json',
  '.md': 'text/markdown',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.rtf': 'application/rtf',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain',
  '.webp': 'image/webp',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.zip': 'application/zip',
})

const cleanDisplayName = (value) => {
  const base = path.basename(String(value || 'file'))
  const printable = [...base].filter((char) => {
    const code = char.codePointAt(0)
    return code >= 0x20 && code !== 0x7f
  }).join('').trim()
  return (printable || 'file').slice(-80)
}

const containedPath = (root, candidate) => candidate === root || candidate.startsWith(`${root}${path.sep}`)

export async function prepareRoomFile({ cwd, filePath, name, maxBytes = ROOM_FILE_MAX_BYTES } = {}) {
  if (!cwd || !filePath) throw new Error('A workspace and file path are required.')
  const root = await fs.realpath(cwd)
  const candidate = path.isAbsolute(filePath) ? filePath : path.resolve(root, filePath)
  const real = await fs.realpath(candidate)
  if (!containedPath(root, real) || real === root) throw new Error('The file must be inside this terminal workspace.')
  const stat = await fs.stat(real)
  if (!stat.isFile()) throw new Error('The requested path is not a file.')
  if (stat.size > maxBytes) throw new Error(`The file exceeds the ${Math.floor(maxBytes / 1024 / 1024)} MB room limit.`)
  const bytes = await fs.readFile(real)
  const displayName = cleanDisplayName(name || real)
  const extension = path.extname(displayName || real).toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 12)
  return {
    bytes,
    displayName,
    extension,
    mediaType: MEDIA_TYPES[extension] || 'application/octet-stream',
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

export function priorRoomFileReceipt(events, sha256) {
  for (let index = (events || []).length - 1; index >= 0; index--) {
    for (const file of events[index]?.files || []) {
      if (file?.sha256 === sha256 && file?.path) return file
    }
  }
  return null
}

export async function uploadRoomFile({ storage, room, cwd, filePath, name, priorEvents = [], id = randomUUID() } = {}) {
  if (!storage?.from || !room) throw new Error('Room attachment storage is unavailable.')
  const prepared = await prepareRoomFile({ cwd, filePath, name })
  const prior = priorRoomFileReceipt(priorEvents, prepared.sha256)
  if (prior) return { file: prior, reused: true }

  const storagePath = `code/${room}/${id}${prepared.extension}`
  const { error } = await storage.from('session-attachments').upload(storagePath, prepared.bytes, {
    contentType: prepared.mediaType,
    upsert: false,
  })
  if (error) throw new Error(`Room attachment upload failed: ${error.message || error}`)
  return {
    reused: false,
    file: {
      id,
      name: prepared.displayName,
      path: storagePath,
      mediaType: prepared.mediaType,
      size: prepared.bytes.length,
      sha256: prepared.sha256,
    },
  }
}
