import test from 'node:test'
import assert from 'node:assert/strict'
import { isMfaRequiredError, scheduleTokenRefresh } from './account.mjs'


test('recognises the PostgREST two-factor rejection', () => {
  assert.equal(isMfaRequiredError({ code: '42501', hint: 'mfa_required', message: 'Two-factor verification required' }), true)
  assert.equal(isMfaRequiredError({ message: 'Two-factor verification required' }), true)
  assert.equal(isMfaRequiredError({ code: '42501', message: 'permission denied for table x' }), false)
  assert.equal(isMfaRequiredError(null), false)
})

test('refreshNow refreshes promptly, then backs off instead of looping', async () => {
  let refreshes = 0
  const handle = scheduleTokenRefresh({
    sb: {},
    session: { refresh_token: 'r0', expires_at: Math.floor(Date.now() / 1000) + 3600 },
    refresh: async () => { refreshes++; return { session: { refresh_token: `r${refreshes}`, access_token: 'a', expires_at: Math.floor(Date.now() / 1000) + 3600 } } },
  })
  try {
    assert.equal(handle.refreshNow(), true)
    await new Promise((r) => setTimeout(r, 1300))
    assert.equal(refreshes, 1, 'forced refresh ran within ~1s, not at the hourly expiry')
    assert.equal(handle.refreshNow(), false, 'a second rejection inside the backoff window does not rotate again')
    handle.resetForcedBackoff()
    assert.equal(handle.refreshNow(), false, 'reset shortens future gaps but never bypasses the current window')
  } finally { handle.cancel() }
})
