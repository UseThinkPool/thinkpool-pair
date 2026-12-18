import test from 'node:test'
import assert from 'node:assert/strict'
import { createSharedControlSubscription } from './host-control-channels.mjs'

// Full control is retired (20261216030000). The shared tpcontrol topic is never
// joined, whatever partner_access the database or an owner frame reports, so a
// partner frame on it can never reach a host-changing handler.
test('Full control is retired: no access value ever joins the shared topic', async () => {
  const opened = []
  const subscription = createSharedControlSubscription({
    open: () => { const channel = {}; opened.push(channel); return channel },
    close: async () => {},
  })
  for (const access of ['review', 'control', 'CONTROL', 'forged', undefined, null]) {
    await subscription.setAccess(access)
    assert.equal(opened.length, 0, `setAccess(${String(access)}) must not join tpcontrol`)
    assert.equal(subscription.isCurrent(undefined), false)
  }
  await subscription.dispose()
  await subscription.setAccess('control')
  assert.equal(opened.length, 0, 'disposal cannot open a channel either')
})
