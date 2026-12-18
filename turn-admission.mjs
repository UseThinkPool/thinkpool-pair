// Only preparation is serialized. Stop bypasses this queue, and independent
// terminals have independent tails. Bound retained closures during a stall.
export function createTurnAdmissionQueue({ maxPending = 128 } = {}) {
  const entries = new WeakMap()
  return (entry, task) => {
    if (!entry || typeof task !== 'function') return Promise.resolve()
    let state = entries.get(entry)
    if (!state) { state = { tail: Promise.resolve(), count: 0 }; entries.set(entry, state) }
    if (state.count >= maxPending) return Promise.reject(new Error('Too many pending turns; wait for this lane to finish preparing.'))
    state.count++
    const current = state.tail.then(task)
    const settle = () => {
      state.count--
      if (!state.count && entries.get(entry) === state) entries.delete(entry)
    }
    // This tail always resolves. Using current.finally alone creates a second,
    // unobserved rejection even when the caller handles the returned current.
    state.tail = current.then(settle, settle)
    return current
  }
}
