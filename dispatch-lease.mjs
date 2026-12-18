// One live dispatch intent per structured terminal.
//
// Durable permission rows can outlive the agent turn that requested them. The
// lease is the bridge-local execution fence: arguments still need the durable
// fingerprint/authority checks, and the matching intent must also remain current
// until the lane is created. A newer human turn or abort supersedes the lease, so
// a late (otherwise valid) approval cannot resurrect an old runtime choice.

const nextGeneration = (entry) =>
  (Number.isSafeInteger(entry?.dispatchGeneration) ? entry.dispatchGeneration : 0) + 1

export function beginDispatchLease (entry, permissionId) {
  if (!entry || !permissionId) return Object.freeze({ ok: false, code: 'invalid_dispatch' })
  if (entry.dispatchLease) return Object.freeze({ ok: false, code: 'dispatch_pending', active: entry.dispatchLease })
  const lease = Object.freeze({ permissionId, generation: nextGeneration(entry) })
  entry.dispatchGeneration = lease.generation
  entry.dispatchLease = lease
  return Object.freeze({ ok: true, lease })
}

export function isDispatchLeaseCurrent (entry, lease) {
  return Boolean(entry && lease && entry.dispatchLease === lease && entry.dispatchGeneration === lease.generation)
}

export function finishDispatchLease (entry, lease) {
  if (!isDispatchLeaseCurrent(entry, lease)) return false
  entry.dispatchLease = null
  return true
}

export function supersedeDispatchLease (entry) {
  const lease = entry?.dispatchLease || null
  if (!entry || !lease) return null
  entry.dispatchGeneration = nextGeneration(entry)
  entry.dispatchLease = null
  return lease
}
