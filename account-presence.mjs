// Account presence split (bridge 0.7.494).
//
// A room code is a join key: any signed-in user who knows it can join the room.
// The account presence used to publish every served code (plus readiness,
// refusals and the update queue with room names) on the PUBLIC tpacct:<uid>
// topic, readable by anyone who knows the owner's user id, which every past room
// partner does. The full meta now rides the owner-only private
// tpacct-control:<uid> topic; the public topic keeps only what a partner's room
// page needs to tell "bridge up" and pick a provider.
//
// Allowlist, not denylist: a field added to the full meta later stays private
// until someone deliberately publishes it here.
export const PUBLIC_ACCOUNT_PRESENCE_FIELDS = Object.freeze([
  'name',            // machine label; the room page filters bridge metas by it
  'bridgeId',        // per-boot generation id; the self-echo watchdog matches it
  'version',
  'service',
  'providerPubKey',  // public half of the provider-sealing keypair
  'providers',       // id/name/model only, never keys or base URLs
  'agents',          // installed runtime catalog for the first-agent picker
  'accountAuthState',
  'ts',
])

export function publicAccountPresence(full = {}) {
  const out = {}
  for (const key of PUBLIC_ACCOUNT_PRESENCE_FIELDS) {
    if (full[key] !== undefined) out[key] = full[key]
  }
  return out
}
