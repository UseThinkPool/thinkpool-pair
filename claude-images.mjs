// claude-images.mjs — attached room images as native Claude image blocks.
//
// The bridge hands every runtime the same bridge-owned, canonical upload paths
// (codex-images.mjs nativeImageCandidates/waitForNativeImages). Codex and Hermes
// already receive them as real images; Claude used to get only the quoted path
// and had to spend a Read call. This encodes each path as a base64 image block.
//
// The Messages API accepts JPEG, PNG, GIF and WebP up to 5 MB per image. The type
// is sniffed from magic bytes (never trusted from the extension), and anything
// unsupported or oversized is skipped: the quoted path stays in the prompt text,
// so the model can still Read it (Claude Code's Read downsizes large images).
import fs from 'node:fs'

export const CLAUDE_IMAGE_MAX_BYTES = 5 * 1024 * 1024
export const CLAUDE_IMAGE_MAX_COUNT = 8

export function sniffImageMediaType(buf) {
  if (!buf || buf.length < 12) return null
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') return 'image/gif'
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

export function claudeImageBlock(filePath, { readFile = fs.readFileSync, maxBytes = CLAUDE_IMAGE_MAX_BYTES } = {}) {
  let buf
  try { buf = readFile(filePath) } catch { return null }
  if (!buf || !buf.length || buf.length > maxBytes) return null
  const mediaType = sniffImageMediaType(buf)
  if (!mediaType) return null
  return { type: 'image', source: { type: 'base64', media_type: mediaType, data: buf.toString('base64') } }
}

export function claudeImageBlocks(paths, options = {}) {
  if (!Array.isArray(paths) || !paths.length) return []
  const blocks = []
  for (const p of paths.slice(0, CLAUDE_IMAGE_MAX_COUNT)) {
    const block = claudeImageBlock(p, options)
    if (block) blocks.push(block)
  }
  return blocks
}
