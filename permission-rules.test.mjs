import assert from 'node:assert/strict'
import test from 'node:test'
import {
  activePermissionRuleAllows,
  allowsCodePermissionRule,
  codePermissionRuleSignature,
  fetchCodePermissionRules,
} from './permission-rules.mjs'

const OWNER = '11111111-1111-4111-8111-111111111111'
const PARTNER = '22222222-2222-4222-8222-222222222222'
const AUTH = {
  supabaseUrl: 'https://project.supabase.co/',
  anonKey: 'anon-key',
  token: 'member-token',
  roomCode: 'ROOM42',
}

test('durable rules cover only one exact medium or network tool signature', () => {
  assert.equal(codePermissionRuleSignature('Bash', 'medium'), 'Bash:medium')
  assert.equal(codePermissionRuleSignature('WebFetch', 'network'), 'WebFetch:network')
  assert.equal(codePermissionRuleSignature('Bash', 'high'), null)
  assert.equal(codePermissionRuleSignature('Bash', 'ask'), null)
  assert.equal(codePermissionRuleSignature('../Bash', 'medium'), null)
  const rules = [{ tool_name: 'Bash', risk: 'medium', revoked_at: null, created_by: OWNER }]
  assert.equal(activePermissionRuleAllows(rules, { toolName: 'Bash', risk: 'medium', ownerId: OWNER }), true)
  assert.equal(activePermissionRuleAllows(rules, { toolName: 'Bash', risk: 'network', ownerId: OWNER }), false)
  assert.equal(activePermissionRuleAllows([{ ...rules[0], revoked_at: '2026-08-05T00:00:00Z' }], { toolName: 'Bash', risk: 'medium', ownerId: OWNER }), false)
})

test('only a rule the room owner created auto-allows; unknown owner fails closed', () => {
  const partnerRule = [{ tool_name: 'Bash', risk: 'medium', revoked_at: null, created_by: PARTNER }]
  assert.equal(activePermissionRuleAllows(partnerRule, { toolName: 'Bash', risk: 'medium', ownerId: OWNER }), false,
    'a rule a partner created under retired Full control must not auto-allow on the owner machine')
  const ownerRule = [{ ...partnerRule[0], created_by: OWNER }]
  assert.equal(activePermissionRuleAllows(ownerRule, { toolName: 'Bash', risk: 'medium' }), false, 'no owner id → card')
  assert.equal(activePermissionRuleAllows(ownerRule, { toolName: 'Bash', risk: 'medium', ownerId: null }), false)
  assert.equal(activePermissionRuleAllows([{ tool_name: 'Bash', risk: 'medium', revoked_at: null }], { toolName: 'Bash', risk: 'medium', ownerId: OWNER }), false,
    'a rule without created_by never counts')
})

test('bridge lists current room rules with member auth and never sends credentials in the body', async () => {
  let call
  const fetcher = async (url, options) => {
    call = { url, options }
    return { ok: true, json: async () => [{ id: 'rule-1', tool_name: 'Bash', risk: 'medium', revoked_at: null }] }
  }
  const result = await fetchCodePermissionRules({ ...AUTH, fetcher })
  assert.equal(result.ok, true)
  assert.equal(result.rules.length, 1)
  assert.equal(call.url, 'https://project.supabase.co/rest/v1/rpc/list_code_permission_rules')
  assert.equal(call.options.headers.Authorization, 'Bearer member-token')
  assert.deepEqual(JSON.parse(call.options.body), { p_session_code: 'ROOM42', p_include_revoked: false })
  assert.doesNotMatch(call.options.body, /member-token|anon-key/)
})

test('bridge fails safe to the ordinary card when rules are absent, invalid, or high risk', async () => {
  let calls = 0
  const fetcher = async () => { calls += 1; return { ok: true, json: async () => [{ tool_name: 'Bash', risk: 'medium', revoked_at: null, created_by: OWNER }] } }
  assert.equal(await allowsCodePermissionRule({ ...AUTH, toolName: 'Bash', risk: 'high', ownerId: OWNER, fetcher }), false)
  assert.equal(calls, 0)
  assert.equal(await allowsCodePermissionRule({ ...AUTH, toolName: 'Bash', risk: 'network', ownerId: OWNER, fetcher }), false)
  assert.equal(await allowsCodePermissionRule({ ...AUTH, toolName: 'Bash', risk: 'medium', ownerId: OWNER, fetcher }), true)
  assert.equal(await allowsCodePermissionRule({ ...AUTH, toolName: 'Bash', risk: 'medium', ownerId: PARTNER, fetcher }), false)
  assert.equal(await allowsCodePermissionRule({ ...AUTH, toolName: 'Bash', risk: 'medium', fetcher }), false)
  const unavailable = await fetchCodePermissionRules({ ...AUTH, fetcher: async () => ({ ok: false, status: 404 }) })
  assert.deepEqual(unavailable, { ok: false, code: 'permission_rules_unavailable', rules: [] })
})
