import { PARTNER_ACCESS, normalizePartnerAccess } from './pair-access.mjs'

// Realtime channels cannot be subscribed twice. A revoked shared topic must be
// fully retired before a fresh grant creates another object for that topic.
export function createSharedControlSubscription({ open, close }) {
  let wanted = false
  let disposed = false
  let channel = null
  let revision = 0
  let chain = Promise.resolve()
  const reconcile = () => {
    chain = chain.catch(() => { /* the previous caller observed its failure; retry its retained channel */ }).then(async () => {
      if (channel && (!wanted || channel.revision !== revision)) {
        const retired = channel
        await close(retired.value)
        if (channel === retired) channel = null
      }
      if (!disposed && wanted && !channel) channel = { value: open(), revision }
    })
    return chain
  }
  return {
    setAccess(access) {
      const next = !disposed && normalizePartnerAccess(access) === PARTNER_ACCESS.CONTROL
      if (wanted && !next) revision++
      wanted = next
      return reconcile()
    },
    isCurrent(value) { return !disposed && wanted && channel?.revision === revision && channel?.value === value },
    dispose() { disposed = true; wanted = false; revision++; return reconcile() },
  }
}
