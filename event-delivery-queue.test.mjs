import test from 'node:test'
import assert from 'node:assert/strict'
import { acceptedRealtimeDelivery, createEventDeliveryQueue } from './event-delivery-queue.mjs'

test('accepts only an acknowledged Realtime delivery', () => {
  assert.equal(acceptedRealtimeDelivery('ok'), true)
  assert.equal(acceptedRealtimeDelivery({ success: true }), true)
  assert.equal(acceptedRealtimeDelivery('timed out'), false)
  assert.equal(acceptedRealtimeDelivery(null), false)
})

test('retries the failed head before sending a later transcript event', async () => {
  const sent = []
  const outcomes = [null, 'ok', 'ok']
  const queue = createEventDeliveryQueue({
    send: async (frame) => { sent.push(frame.id); return outcomes.shift() },
    wait: async () => {},
    retryDelay: () => 0,
  })
  queue.enqueue({ id: 'assistant' })
  queue.enqueue({ id: 'result' })
  await queue.whenIdle()
  assert.deepEqual(sent, ['assistant', 'assistant', 'result'])
})

test('coalesces queued cumulative snapshots while one frame is in flight', async () => {
  const sent = []
  let releaseFirst
  const first = new Promise((resolve) => { releaseFirst = resolve })
  const queue = createEventDeliveryQueue({
    send: async (frame) => {
      sent.push(frame.id)
      if (frame.id === 'stream-a') await first
      return 'ok'
    },
  })

  queue.enqueue({ id: 'stream-a' }, { coalesceKey: 'term:stream', retry: false })
  queue.enqueue({ id: 'stream-ab' }, { coalesceKey: 'term:stream', retry: false })
  queue.enqueue({ id: 'stream-abc' }, { coalesceKey: 'term:stream', retry: false })
  queue.enqueue({ id: 'assistant-final' })

  const pending = queue.pending()
  releaseFirst()
  assert.equal(pending, 3, 'one in-flight snapshot, one latest snapshot, and the durable final')
  await queue.whenIdle()
  assert.deepEqual(sent, ['stream-a', 'stream-abc', 'assistant-final'])
})

test('a failed volatile snapshot never retry-blocks the durable final', async () => {
  const sent = []
  const queue = createEventDeliveryQueue({
    send: async (frame) => {
      sent.push(frame.id)
      return frame.id === 'stream' ? null : 'ok'
    },
    wait: async () => { throw new Error('volatile delivery must not back off') },
  })

  queue.enqueue({ id: 'stream' }, { coalesceKey: 'term:stream', retry: false })
  queue.enqueue({ id: 'assistant-final' })
  await queue.whenIdle()
  assert.deepEqual(sent, ['stream', 'assistant-final'])
})

test('interleaved volatile lanes coalesce only on their side of a durable final', async () => {
  const sent = []
  let release
  const held = new Promise((resolve) => { release = resolve })
  const queue = createEventDeliveryQueue({
    send: async (frame) => {
      sent.push(frame.id)
      if (frame.id === 'a-1') await held
      return 'ok'
    },
  })
  queue.enqueue({ id: 'a-1' }, { coalesceKey: 'a', retry: false })
  queue.enqueue({ id: 'b-before' }, { coalesceKey: 'b', retry: false })
  queue.enqueue({ id: 'final' })
  queue.enqueue({ id: 'b-after-1' }, { coalesceKey: 'b', retry: false })
  queue.enqueue({ id: 'b-after-2' }, { coalesceKey: 'b', retry: false })
  release()
  await queue.whenIdle()
  assert.deepEqual(sent, ['a-1', 'b-before', 'final', 'b-after-2'])
})

test('coalesces alternating lanes and refuses durable overflow without dropping it', async () => {
  const queue = createEventDeliveryQueue({ send: () => new Promise(() => {}), maxFrames: 4, maxBytes: 1024 })
  for (let i = 0; i < 10_000; i++) queue.enqueue({ id: i }, { coalesceKey: `lane:${i % 2}`, retry: false })
  assert.ok(queue.pending() <= 3, 'in-flight plus one volatile snapshot per lane')
  const first = queue.enqueue({ id: 'final-1', text: 'x'.repeat(400) })
  const second = queue.enqueue({ id: 'final-2', text: 'x'.repeat(400) })
  const third = queue.enqueue({ id: 'final-3', text: 'x'.repeat(400) })
  assert.equal(first.accepted, true)
  assert.equal(second.accepted, true)
  assert.equal(third.accepted, false)
  assert.equal(third.reason, 'backpressure')
  queue.close()
})

test('drain notification permits a deferred durable recovery without another live event', async () => {
  const sent = []
  let release
  const held = new Promise((resolve) => { release = resolve })
  let queue
  let deferred = false
  queue = createEventDeliveryQueue({
    send: async (frame) => {
      sent.push(frame.id)
      if (frame.id === 'held') await held
      return 'ok'
    },
    maxFrames: 1,
    maxBytes: 1024,
    onDrained: () => {
      if (deferred) {
        deferred = false
        queue.enqueue({ id: 'replayed-durable' })
      }
    },
  })
  assert.equal(queue.enqueue({ id: 'held' }).accepted, true)
  await Promise.resolve()
  const overflow = queue.enqueue({ id: 'lost-durable' })
  assert.equal(overflow.reason, 'backpressure')
  deferred = true
  release()
  for (let i = 0; i < 20 && queue.pending(); i++) await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(sent, ['held', 'replayed-durable'])
  queue.close()
})
