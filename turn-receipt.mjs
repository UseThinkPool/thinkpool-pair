const DEFAULT_RECEIPT_LIMIT = 1000

// A transcript row proves only that the person’s words are visible. The browser
// deliberately publishes that row independently from the agent-bound command,
// so it can arrive first while a cancel barrier holds the command. Only this
// persisted registry proves that the bridge already accepted the command.
export function claimTurnReceipt(entry, cid, limit = DEFAULT_RECEIPT_LIMIT) {
  if (!entry || !cid) return { duplicate: false, claimed: false }
  if (!entry.receivedTurnCids) entry.receivedTurnCids = new Set()
  if (entry.receivedTurnCids.has(cid)) return { duplicate: true, claimed: false }

  entry.receivedTurnCids.add(cid)
  while (entry.receivedTurnCids.size > limit) {
    entry.receivedTurnCids.delete(entry.receivedTurnCids.values().next().value)
  }
  return { duplicate: false, claimed: true }
}
