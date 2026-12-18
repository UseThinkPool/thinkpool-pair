import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { canonicalRoomFilePath, nativeImageCandidates, waitForNativeImages } from './codex-images.mjs'

const UPDIR = path.resolve('/tmp/thinkpool-pair/ROOM')

test('published bridge includes the native-image module imported by bridge.mjs', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
  assert.ok(manifest.files.includes('codex-images.mjs'))
})

test('room attachment paths are derived from id and name, never client hostPath', () => {
  assert.equal(canonicalRoomFilePath({
    id: 'abcdef12-rest',
    name: 'screen shot.png',
    hostPath: '/etc/passwd',
  }, { updir: UPDIR }), path.join(UPDIR, 'abcdef12-screen_shot.png'))
})

test('attachment path derivation rejects traversal-shaped ids', () => {
  assert.equal(canonicalRoomFilePath({ id: '../../etc/passwd', name: 'x.png' }, { updir: UPDIR }), null)
  assert.equal(canonicalRoomFilePath({ id: '', name: '../x.png' }, { updir: UPDIR }), null)
})

test('every attached image media type becomes native runtime image input', () => {
  assert.deepEqual(nativeImageCandidates([
    { id: '11111111-a', name: 'one.png', mediaType: 'image/png' },
    { id: '22222222-b', name: 'camera.jpg', mediaType: 'image/jpeg' },
    { id: '33333333-c', name: 'photo.webp', mediaType: 'image/webp' },
    { id: '44444444-d', name: 'animation.gif', mediaType: 'image/gif' },
    { id: '55555555-e', name: 'notes.md', mediaType: 'text/markdown' },
    { id: '66666666-f', name: 'fake.png', mediaType: '' },
    { id: '../../bad', name: 'bad.png', mediaType: 'image/png' },
  ], { updir: UPDIR }), [
    path.join(UPDIR, '11111111-one.png'),
    path.join(UPDIR, '22222222-camera.jpg'),
    path.join(UPDIR, '33333333-photo.webp'),
    path.join(UPDIR, '44444444-animation.gif'),
  ])
})

test('readiness wait is bounded and returns only images that exist', async () => {
  let time = 0
  const checked = []
  const images = await waitForNativeImages([
    { id: '11111111-a', name: 'ready.png', mediaType: 'image/png' },
    { id: '22222222-b', name: 'late.png', mediaType: 'image/png' },
  ], {
    updir: UPDIR,
    timeoutMs: 80,
    pollMs: 40,
    now: () => time,
    sleep: async (ms) => { time += ms },
    isReady: async (candidate) => {
      checked.push(candidate)
      return candidate.endsWith('ready.png')
    },
  })
  assert.deepEqual(images, [path.join(UPDIR, '11111111-ready.png')])
  assert.equal(time, 80)
  assert.ok(checked.length >= 4)
})
