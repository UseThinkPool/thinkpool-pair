// Turn-scoped delivery boundary for room mockups.
//
// A render can finish several tool calls before the agent's final answer. Sending
// its card immediately makes the answer land below it, forcing a phone user to
// scroll back up. Keep active-turn artifacts private until the transcript's real
// terminal boundary has been emitted, then deliver them in render order.
export function completeMockupManifest(manifest, { isReadyFile } = {}) {
  if (typeof isReadyFile !== 'function') throw new TypeError('completeMockupManifest requires isReadyFile')
  if (manifest?.sourceKind === 'preview' && (manifest.deliveryIntent !== 'card' || manifest.readinessValidated !== true)) return false
  const files = [manifest?.desktop, manifest?.mobile, manifest?.snapshot || manifest?.source || manifest?.html]
  return files.every((file) => !!file && isReadyFile(file))
}

export function isMockupDeliveryBoundary(event, { turnActive = false } = {}) {
  if (!event || event.continuesQueued) return false
  if (event.kind === 'result') return true
  return event.kind === 'error' && !turnActive
}

export class MockupDeliveryQueue {
  constructor({ deliver } = {}) {
    if (typeof deliver !== 'function') throw new TypeError('MockupDeliveryQueue requires deliver')
    this.deliver = deliver
    this.pending = new Map()
  }

  enqueue(owner, item, { active = false, key = null } = {}) {
    if (!owner || !active) return { queued: false, delivery: Promise.resolve().then(() => this.deliver(item)) }
    const queue = this.pending.get(owner) || []
    const existing = key == null ? -1 : queue.findIndex((entry) => entry.key === key)
    if (existing >= 0) {
      queue[existing] = { item, key }
      this.pending.set(owner, queue)
      return { queued: true, replaced: true, delivery: null }
    }
    queue.push({ item, key })
    this.pending.set(owner, queue)
    return { queued: true, replaced: false, delivery: null }
  }

  count(owner) {
    return (this.pending.get(owner) || []).length
  }

  async flush(owner) {
    const queue = this.pending.get(owner) || []
    this.pending.delete(owner)
    for (const entry of queue) await this.deliver(entry.item)
    return queue.length
  }

  clear(owner) {
    const count = this.count(owner)
    this.pending.delete(owner)
    return count
  }
}
