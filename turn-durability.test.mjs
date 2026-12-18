import test from 'node:test'
import assert from 'node:assert/strict'
import { createTurnAdmissionQueue } from './turn-admission.mjs'
import { hasPendingCommandRecovery, recordCommand, recoverableCommands, transitionCommand, unnotifiedRecoveryCommands } from './durable-command-journal.mjs'

test('ordinary turns serialize across asynchronous preparation', async () => {
  const entry = {}; const admit = createTurnAdmissionQueue(); const order = []
  let release
  const held = new Promise((resolve) => { release = resolve })
  const first = admit(entry, async () => { order.push('first-start'); await held; order.push('first-end') })
  const second = admit(entry, async () => { order.push('second') })
  await new Promise((resolve) => setImmediate(resolve)); assert.deepEqual(order, ['first-start'])
  release(); await Promise.all([first, second])
  assert.deepEqual(order, ['first-start', 'first-end', 'second'])
})

test('journal retains pre-dispatch input and makes dispatch ambiguity explicit', () => {
  const entry = {}
  recordCommand(entry, { term: 't', cid: 'one', text: 'keep this' })
  assert.equal(recoverableCommands(entry)[0].recovery, 'safe_redelivery')
  transitionCommand(entry, 'one', 'dispatching')
  const recovered = recoverableCommands(entry)[0]
  assert.equal(recovered.recovery, 'dispatch_uncertain')
  assert.equal(recovered.payload.text, 'keep this')
  assert.equal(entry.commandJournal[0].state, 'recovery_required')
})

test('a command accepted by the native runtime is still uncertain after a crash before its terminal result', () => {
  const entry = {}
  recordCommand(entry, { term: 't', cid: 'accepted', text: 'full payload', by: 'Maks', authorId: 'author-1' })
  transitionCommand(entry, 'accepted', 'dispatched')
  const recovered = recoverableCommands(entry)[0]
  assert.equal(recovered.recovery, 'dispatch_uncertain')
  assert.equal(recovered.payload.authorId, 'author-1')
  assert.equal(entry.commandJournal[0].state, 'recovery_required')
})

test('journal saturation preserves every unresolved accepted command', () => {
  const entry = {}
  for (let i = 0; i < 128; i++) recordCommand(entry, { cid: String(i), text: 'pending' })
  assert.throws(() => recordCommand(entry, { cid: 'overflow', text: 'must not evict' }), /capacity|full/i)
  assert.equal(entry.commandJournal[0].cid, '0')
  transitionCommand(entry, '0', 'completed')
  recordCommand(entry, { cid: 'replacement', text: 'space from completed record only' })
  assert.equal(entry.commandJournal.length, 128)
  assert.ok(entry.commandJournal.some(r => r.cid === '1'))
})

test('restoring the same unresolved request never repeats its notice, even after log trimming', () => {
  let entry = { log: [] }
  recordCommand(entry, { cid: 'uncertain', text: 'retained request' })
  transitionCommand(entry, 'uncertain', 'dispatched')
  assert.equal(unnotifiedRecoveryCommands(entry, recoverableCommands(entry)).length, 1)
  entry = JSON.parse(JSON.stringify(entry))
  assert.equal(unnotifiedRecoveryCommands(entry, recoverableCommands(entry)).length, 0)
  assert.equal(entry.commandJournal[0].state, 'recovery_required', 'deduplication must not pretend the request finished')
  delete entry.commandJournal[0].recoveryNotified
  entry.log = [{ kind: 'error', recoverable: true, commandCid: 'uncertain' }]
  assert.equal(unnotifiedRecoveryCommands(entry, recoverableCommands(entry)).length, 0, 'migrate an existing notice without re-emitting it')
  entry.log = []
  assert.equal(unnotifiedRecoveryCommands(entry, recoverableCommands(entry)).length, 0)
})

test('a notified uncertain turn is settled by a later completed turn, not recovered forever', () => {
  // Shape of Max's 2026-12-14 lane 3ae6303c: one record left recovery_required on
  // 2026-12-07 (notified), then 69 completed turns. Every restore read it as live
  // journal recovery and nulled the recap carry, so the fresh session woke blank.
  const journal = [
    { cid: 'stale', state: 'recovery_required', payload: { text: 'H' }, createdAt: 1796646849028, updatedAt: 1797275426245, recoveryNotified: true },
    { cid: 'later', state: 'completed', payload: { text: 'Mad Clown' }, createdAt: 1797278815465, updatedAt: 1797278828412 },
  ]
  assert.equal(hasPendingCommandRecovery(journal), false)
  const entry = { log: [], commandJournal: JSON.parse(JSON.stringify(journal)) }
  assert.deepEqual(recoverableCommands(entry), [])
  assert.equal(entry.commandJournal[0].state, 'completed')
  assert.equal(entry.commandJournal[0].resolution, 'superseded')
})

test('an uncertain turn stays pending until the person has been told and moved on', () => {
  const entry = { log: [] }
  recordCommand(entry, { cid: 'older', text: 'done earlier' })
  transitionCommand(entry, 'older', 'completed')
  recordCommand(entry, { cid: 'uncertain', text: 'in flight at restart' })
  entry.commandJournal[1].createdAt = entry.commandJournal[0].createdAt + 1
  transitionCommand(entry, 'uncertain', 'dispatched')
  assert.equal(hasPendingCommandRecovery(entry.commandJournal), true, 'an earlier completion never settles a newer turn')
  assert.equal(unnotifiedRecoveryCommands(entry, recoverableCommands(entry)).length, 1)
  const noticeAt = entry.commandJournal[1].notifiedAt
  assert.ok(noticeAt > 0)
  assert.equal(hasPendingCommandRecovery(entry.commandJournal), true, 'notified but nothing completed since')
  recordCommand(entry, { cid: 'next', text: 'new request' })
  entry.commandJournal[2].createdAt = noticeAt + 1
  assert.equal(hasPendingCommandRecovery(entry.commandJournal), true, 'a received-but-unfinished turn settles nothing')
  transitionCommand(entry, 'next', 'completed')
  assert.equal(hasPendingCommandRecovery(entry.commandJournal), false)
  assert.equal(recoverableCommands(entry).length, 0)
  assert.equal(entry.commandJournal[1].resolution, 'superseded')
})

test('admission queue bounds waiting closures and consumes failures without an orphan rejection', async () => {
  const admit = createTurnAdmissionQueue({ maxPending: 3 }); const entry = {}
  let release; const held = new Promise(r => { release = r }); let rejected = false
  const tasks = Array.from({ length: 3 }, () => admit(entry, () => held))
  const extra = admit(entry, () => {}).catch(() => { rejected = true })
  try {
    await new Promise(r => setImmediate(r))
    assert.equal(rejected, true, 'saturation is rejected before retaining another payload')
  } finally { release(); await Promise.all([...tasks, extra]) }
  await assert.rejects(admit(entry, () => { throw new Error('preparation failed') }), /preparation failed/)
  await new Promise(r => setImmediate(r))
  await admit(entry, () => {})
})

test('disk failure produces no receipt and no dispatch; results settle in admission order', async () => {
  const { acceptDurableCommand, beginCommandDispatch, completeCommand, takeCommandResult } = await import('./durable-command-journal.mjs')
  const entry = { flush: () => false }
  assert.throws(() => acceptDurableCommand(entry, { cid: 'a', text: 'first' }), /persistence failed/)
  assert.equal(entry.receivedTurnCids.has('a'), false)
  entry.flush = () => true
  acceptDurableCommand(entry, { cid: 'a', text: 'first' })
  entry.flush = () => false
  assert.throws(() => beginCommandDispatch(entry, 'a'), /agent was not called/)
  assert.equal(entry.commandJournal[0].state, 'received')
  entry.flush = () => true
  beginCommandDispatch(entry, 'a')
  acceptDurableCommand(entry, { cid: 'b', text: 'second' })
  beginCommandDispatch(entry, 'b')
  const first = takeCommandResult(entry)
  assert.equal(first, 'a')
  completeCommand(entry, first)
  assert.equal(entry.commandJournal.find(r => r.cid === 'b').state, 'dispatching')
  assert.equal(takeCommandResult(entry), 'b')
})


test('full acknowledged intent survives actual child-process kills on both sides of dispatch', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const { spawnSync } = await import('node:child_process')
  const { loadAll } = await import('./session-store.mjs')
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-journal-crash-'))
  const previous = process.env.TP_PAIR_ROOT
  const journalURL = new URL('./durable-command-journal.mjs', import.meta.url).href
  const storeURL = new URL('./session-store.mjs', import.meta.url).href
  try {
    process.env.TP_PAIR_ROOT = directory
    for (const dispatch of [false, true]) {
      const id = dispatch ? 'dispatch' : 'received'
      const script = `import { acceptDurableCommand, beginCommandDispatch } from ${JSON.stringify(journalURL)};
        import { flushSession } from ${JSON.stringify(storeURL)};
        const entry={}; entry.flush=()=>flushSession('CRASH','${id}',{runtime:'codex',log:[],commandJournal:entry.commandJournal,receivedTurnCids:[...(entry.receivedTurnCids||[])]});
        acceptDurableCommand(entry,{cid:'${id}',text:'preserve my full request',authorId:'author',files:[{name:'image.png'}]});
        ${dispatch ? `beginCommandDispatch(entry,'${id}');` : ''}
        process.kill(process.pid,'SIGKILL');`
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, TP_PAIR_ROOT: directory } })
      assert.equal(result.signal, 'SIGKILL')
      const stored = loadAll('CRASH').find(r => r.id === id)
      assert.ok(stored.receivedTurnCids.includes(id))
      const recovery = recoverableCommands(stored)[0]
      assert.equal(recovery.payload.text, 'preserve my full request')
      assert.equal(recovery.payload.authorId, 'author')
      assert.equal(recovery.payload.files[0].name, 'image.png')
      assert.equal(recovery.recovery, dispatch ? 'dispatch_uncertain' : 'safe_redelivery')
    }
  } finally {
    if (previous === undefined) delete process.env.TP_PAIR_ROOT
    else process.env.TP_PAIR_ROOT = previous
    fs.rmSync(directory, { recursive: true, force: true })
  }
})
