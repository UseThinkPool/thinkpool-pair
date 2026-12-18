import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PAIR_EVENT_CLASS,
  PARTNER_ACCESS,
  bridgeHostControlTransportAllowed,
  classifyPairEvent,
  normalizePartnerAccess,
} from './pair-access.mjs'

test('host commands ride only the owner path; retired Full control grants nothing', () => {
  assert.equal(normalizePartnerAccess(), PARTNER_ACCESS.REVIEW)
  assert.equal(normalizePartnerAccess('control'), PARTNER_ACCESS.REVIEW, 'a stored or revived control value is still Review')
  assert.equal(bridgeHostControlTransportAllowed({ partnerAccess: 'review', transport: 'shared' }), false)
  assert.equal(bridgeHostControlTransportAllowed({ partnerAccess: 'review', transport: 'owner' }), true)
  assert.equal(bridgeHostControlTransportAllowed({ partnerAccess: 'control', transport: 'shared' }), false)
})

test('Stop remains on the member collaboration plane, separate from host controls', () => {
  assert.equal(classifyPairEvent('provider-switch'), PAIR_EVENT_CLASS.HOST_CONTROL)
  assert.equal(classifyPairEvent('code-abort'), PAIR_EVENT_CLASS.STOP)
  assert.equal(classifyPairEvent('code-turn'), PAIR_EVENT_CLASS.HOST_CONTROL)
})
