import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { prepareRoomFile, uploadRoomFile } from './room-file-delivery.mjs'

test('room file delivery uploads a bounded workspace file with durable metadata', async (t) => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'thinkpool-room-file-'))
  t.after(() => fs.rm(cwd, { recursive: true, force: true }))
  await fs.writeFile(path.join(cwd, 'lease.pdf'), Buffer.from('%PDF-test'))
  const calls = []
  const storage = { from(bucket) { return { async upload(storagePath, bytes, options) { calls.push({ bucket, storagePath, bytes, options }); return { error: null } } } } }

  const delivered = await uploadRoomFile({ storage, room: 'ABC123', cwd, filePath: 'lease.pdf', id: 'receipt-1' })

  assert.equal(delivered.reused, false)
  assert.deepEqual(delivered.file, {
    id: 'receipt-1',
    name: 'lease.pdf',
    path: 'code/ABC123/receipt-1.pdf',
    mediaType: 'application/pdf',
    size: 9,
    sha256: delivered.file.sha256,
  })
  assert.match(delivered.file.sha256, /^[a-f0-9]{64}$/)
  assert.equal(calls[0].bucket, 'session-attachments')
  assert.equal(calls[0].bytes.toString(), '%PDF-test')
  assert.deepEqual(calls[0].options, { contentType: 'application/pdf', upsert: false })
})

test('room file delivery rejects paths outside the terminal workspace, including symlinks', async (t) => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'thinkpool-room-file-'))
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'thinkpool-room-file-outside-'))
  t.after(() => Promise.all([fs.rm(cwd, { recursive: true, force: true }), fs.rm(outside, { recursive: true, force: true })]))
  const secret = path.join(outside, 'secret.txt')
  await fs.writeFile(secret, 'secret')
  await fs.symlink(secret, path.join(cwd, 'escape.txt'))

  await assert.rejects(() => prepareRoomFile({ cwd, filePath: secret }), /inside this terminal workspace/)
  await assert.rejects(() => prepareRoomFile({ cwd, filePath: 'escape.txt' }), /inside this terminal workspace/)
})

test('room file delivery reuses the prior content receipt without uploading twice', async (t) => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'thinkpool-room-file-'))
  t.after(() => fs.rm(cwd, { recursive: true, force: true }))
  await fs.writeFile(path.join(cwd, 'report.docx'), 'same bytes')
  const prepared = await prepareRoomFile({ cwd, filePath: 'report.docx' })
  const prior = { id: 'prior', name: 'report.docx', path: 'code/ROOM/prior.docx', mediaType: prepared.mediaType, size: 10, sha256: prepared.sha256 }
  let uploads = 0
  const storage = { from() { return { async upload() { uploads++; return { error: null } } } } }

  const delivered = await uploadRoomFile({ storage, room: 'ROOM', cwd, filePath: 'report.docx', priorEvents: [{ kind: 'assistant', files: [prior] }] })

  assert.equal(delivered.reused, true)
  assert.equal(delivered.file, prior)
  assert.equal(uploads, 0)
})
