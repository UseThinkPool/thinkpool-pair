import test from 'node:test'
import assert from 'node:assert/strict'
import { MockupDeliveryQueue, completeMockupManifest, isMockupDeliveryBoundary } from './mockup-delivery.mjs'

test('a room card requires ready desktop, mobile, and source assets', () => {
  const ready = new Set(['desktop.png', 'mobile.png', 'source.html'])
  const isReadyFile = (file) => ready.has(file)
  assert.equal(completeMockupManifest({ desktop: 'desktop.png', mobile: 'mobile.png', source: 'source.html' }, { isReadyFile }), true)
  assert.equal(completeMockupManifest({ desktop: 'desktop.png', mobile: '', source: 'source.html' }, { isReadyFile }), false)
  assert.equal(completeMockupManifest({ desktop: 'desktop.png', mobile: 'mobile.png', source: 'missing.html' }, { isReadyFile }), false)
})

test('application preview manifests require explicit card intent and semantic readiness', () => {
  const isReadyFile = () => true
  const base = { sourceKind: 'preview', desktop: 'desktop.png', mobile: 'mobile.png', snapshot: 'source.html' }
  assert.equal(completeMockupManifest(base, { isReadyFile }), false)
  assert.equal(completeMockupManifest({ ...base, deliveryIntent: 'card' }, { isReadyFile }), false)
  assert.equal(completeMockupManifest({ ...base, deliveryIntent: 'card', readinessValidated: true }, { isReadyFile }), true)
})

test('only a terminal result or idle error releases the turn queue', () => {
  assert.equal(isMockupDeliveryBoundary({ kind: 'result' }, { turnActive: true }), true)
  assert.equal(isMockupDeliveryBoundary({ kind: 'result', continuesQueued: true }, { turnActive: false }), false)
  assert.equal(isMockupDeliveryBoundary({ kind: 'error' }, { turnActive: true }), false)
  assert.equal(isMockupDeliveryBoundary({ kind: 'error' }, { turnActive: false }), true)
  assert.equal(isMockupDeliveryBoundary({ kind: 'assistant' }, { turnActive: false }), false)
})

test('active-turn mockups wait for the explicit terminal flush and preserve render order', async () => {
  const delivered = []
  const queue = new MockupDeliveryQueue({ deliver: async (item) => delivered.push(item.slug) })

  assert.equal(queue.enqueue('lane-a', { slug: 'first' }, { active: true }).queued, true)
  assert.equal(queue.enqueue('lane-a', { slug: 'second' }, { active: true }).queued, true)
  assert.deepEqual(delivered, [])
  assert.equal(queue.count('lane-a'), 2)

  assert.equal(await queue.flush('lane-a'), 2)
  assert.deepEqual(delivered, ['first', 'second'])
  assert.equal(queue.count('lane-a'), 0)
})

test('a newer render replaces the same queued deliverable instead of duplicating cards', async () => {
  const delivered = []
  const queue = new MockupDeliveryQueue({ deliver: async (item) => delivered.push(item.slug) })

  assert.equal(queue.enqueue('lane-a', { slug: 'attempt-1' }, { active: true, key: 'preview:route:title' }).replaced, false)
  assert.equal(queue.enqueue('lane-a', { slug: 'attempt-2' }, { active: true, key: 'preview:route:title' }).replaced, true)
  assert.equal(queue.count('lane-a'), 1)
  assert.equal(await queue.flush('lane-a'), 1)
  assert.deepEqual(delivered, ['attempt-2'])
})

test('idle-lane mockups deliver immediately because the final boundary already passed', async () => {
  const delivered = []
  const queue = new MockupDeliveryQueue({ deliver: async (item) => delivered.push(item.slug) })
  const accepted = queue.enqueue('lane-a', { slug: 'ready' }, { active: false })

  assert.equal(accepted.queued, false)
  await accepted.delivery
  assert.deepEqual(delivered, ['ready'])
})

test('closing a lane discards cards that never reached a final response', async () => {
  const delivered = []
  const queue = new MockupDeliveryQueue({ deliver: async (item) => delivered.push(item.slug) })
  queue.enqueue('lane-a', { slug: 'unfinished' }, { active: true })

  assert.equal(queue.clear('lane-a'), 1)
  assert.equal(await queue.flush('lane-a'), 0)
  assert.deepEqual(delivered, [])
})
