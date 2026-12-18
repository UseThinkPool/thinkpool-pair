import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { flushSession, loadAll } from './session-store.mjs'

test('persisted room restore ignores current and future JSON sidecars', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-persisted-compat-'))
  const previous = process.env.TP_PAIR_ROOT
  process.env.TP_PAIR_ROOT = root
  const room = 'COMPATROOM'
  const roomDir = path.join(root, room)

  try {
    fs.mkdirSync(roomDir, { recursive: true })
    fs.writeFileSync(path.join(roomDir, 'old-terminal.json'), JSON.stringify({
      id: 'old-terminal',
      runtime: 'codex',
      model: 'gpt-6-astra',
      savedAt: 100,
      log: [{ kind: 'you', text: 'survive the upgrade' }],
      futureField: { v: 9 },
    }))
    fs.writeFileSync(path.join(roomDir, 'old-terminal.events.index.json'), JSON.stringify({ v: 3, size: 42 }))
    fs.writeFileSync(path.join(roomDir, 'future-cache.json'), JSON.stringify({ v: 1, records: [] }))

    assert.equal(flushSession(room, 'new-terminal', {
      runtime: 'codex',
      model: 'gpt-6-astra',
      log: [],
    }), true)

    const restored = loadAll(room)
    assert.deepEqual(restored.map((record) => record.id).sort(), ['new-terminal', 'old-terminal'])
    assert.deepEqual(restored.find((record) => record.id === 'old-terminal').futureField, { v: 9 })
    assert.equal(fs.existsSync(path.join(roomDir, 'old-terminal.events.index.json')), true)
    assert.equal(fs.existsSync(path.join(roomDir, 'future-cache.json')), true)
    assert.equal(fs.existsSync(path.join(roomDir, '.archive')), false)
  } finally {
    if (previous === undefined) delete process.env.TP_PAIR_ROOT
    else process.env.TP_PAIR_ROOT = previous
    fs.rmSync(root, { recursive: true, force: true })
  }
})
