import test from 'node:test'
import assert from 'node:assert/strict'
import { createClient } from '@supabase/supabase-js'
import { createEventDeliveryQueue } from './event-delivery-queue.mjs'
import { makeRoutedRealtimeFrame, realtimeWireBytes } from './transport-frame.mjs'

test('connected replay uses the acknowledged socket instead of HTTP content filtering', async () => {
  const { sendAbortableReplayFrame } = await import('./transport-frame.mjs')
  const calls = []
  const channel = {
    channelAdapter: { canPush: () => true },
    send: async (...args) => { calls.push(args); return 'ok' },
  }
  const frame = { event: 'code-replay', payload: { events: [{ kind: 'tool_result', content: 'terminal source output' }] } }
  assert.equal(await sendAbortableReplayFrame(channel, frame, {
    fetchImpl: () => { throw new Error('connected replay must not use REST') },
  }), 'ok')
  assert.deepEqual(calls, [[{ type: 'broadcast', ...frame }, { timeout: 8000 }]])
})

test('cancelled socket replay settles promptly and does not submit a pre-cancelled frame', async () => {
  const { sendAbortableReplayFrame } = await import('./transport-frame.mjs')
  let calls = 0
  let complete
  const channel = { channelAdapter: { canPush: () => true }, send: () => { calls++; return new Promise(resolve => { complete = resolve }) } }
  const controller = new AbortController()
  const frame = { event: 'code-replay', payload: {} }
  const pending = sendAbortableReplayFrame(channel, frame, { signal: controller.signal })
  await Promise.resolve()
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  complete('ok')
  await assert.rejects(sendAbortableReplayFrame(channel, frame, { signal: controller.signal }), { name: 'AbortError' })
  assert.equal(calls, 1)
})

test('a real circular Supabase channel is routing metadata, not wire bytes', async () => {
  const channel = createClient('https://audit.invalid', 'fake').channel('test')
  const frame = makeRoutedRealtimeFrame('code-event', { term: 't', evt: { kind: 'result', seq: 1 } }, channel)
  assert.ok(Number.isFinite(realtimeWireBytes(frame)))
  const sent = []
  const queue = createEventDeliveryQueue({
    send: async (item) => { sent.push(item); return 'ok' },
    sizeOf: realtimeWireBytes,
  })
  assert.equal(queue.enqueue(frame).accepted, true)
  await queue.whenIdle()
  assert.equal(sent.length, 1)
  queue.close()
})

test('abortable replay uses the real private channel endpoint and cancels its request', async () => {
  const { sendAbortableReplayFrame } = await import('./transport-frame.mjs')
  const channel = createClient('https://audit.invalid', 'fake').channel('room:test', { config: { private: true } })
  const controller = new AbortController()
  let observed
  const promise = sendAbortableReplayFrame(channel, { event: 'code-replay', payload: { requestId: 'proof' } }, {
    signal: controller.signal,
    fetchImpl: (url, options) => {
      observed = { url: String(url), options }
      return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
    },
  })
  assert.equal(new URL(observed.url).pathname, '/realtime/v1/api/broadcast')
  assert.deepEqual(JSON.parse(observed.options.body), { messages: [{ topic: 'room:test', event: 'code-replay', payload: { requestId: 'proof' }, private: true }] })
  assert.equal(observed.options.headers.apikey, 'fake')
  assert.equal(observed.options.signal, controller.signal)
  controller.abort()
  await assert.rejects(promise, /aborted/)
})
