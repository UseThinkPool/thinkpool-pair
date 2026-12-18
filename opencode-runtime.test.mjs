import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { createAcpRuntimeAdapter } from './acp-runtime-adapter.mjs'
import { adapterFailureReceipt, runRuntimeAdapterConformance, validateRuntimeAdapter } from './runtime-adapter.mjs'
import { createCompatibilityProfile, projectCompatibilityProfile } from './runtime-compatibility-profile.mjs'
import { opencodeChildEnv, opencodePermissionOutcome, opencodeRoleAdmission } from './opencode-policy.mjs'
import { startOpenCodeSession } from './opencode-session.mjs'
import { structuredRuntimeMetadata, structuredRuntimeRoleSupported, structuredRuntimeSupportsFlow } from './runtime-registry.mjs'
import { runtimeSupportsCapability } from './runtime-contract.mjs'

const fake = fileURLToPath(new URL('./fixtures/fake-acp-server.mjs', import.meta.url))
const waitFor = (predicate, timeoutMs = 3000) => new Promise((resolve, reject) => {
  const started = Date.now(); const timer = setInterval(() => { if (predicate()) { clearInterval(timer); resolve() } else if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(new Error('timed out')) } }, 10)
})

test('OpenCode is an ACP structured runtime but rejects Flow and structural review roles', () => {
  assert.equal(structuredRuntimeMetadata('opencode').command, 'opencode')
  assert.equal(structuredRuntimeMetadata('opencode').protocol, 'acp')
  assert.equal(structuredRuntimeMetadata('opencode').nativeModelCatalog, false)
  assert.equal(structuredRuntimeSupportsFlow('opencode'), false)
  assert.equal(runtimeSupportsCapability('opencode', 'request_user_input'), false)
  assert.equal(runtimeSupportsCapability('opencode', 'request_permission'), true)
  assert.equal(structuredRuntimeRoleSupported('opencode', { sliceType: 'feature' }), true)
  assert.equal(structuredRuntimeRoleSupported('opencode', { sliceType: 'review' }), false)
  assert.equal(structuredRuntimeRoleSupported('opencode', { flowRole: 'builder' }), false)
  assert.deepEqual(opencodeRoleAdmission({ sliceType: 'scaffold' }), { ok: true, role: 'scaffold' })
  assert.equal(opencodeRoleAdmission({ flowRole: 'conductor' }).code, 'flow_roles_unsupported')
})

test('OpenCode policy sanitizes secrets and fails closed for permission denial', () => {
  assert.deepEqual(opencodeChildEnv({ PATH: '/bin', API_KEY: 'hidden', Authorization: 'hidden', SAFE: 'yes' }), { PATH: '/bin', SAFE: 'yes' })
  const options = [
    { optionId: 'allow-always', kind: 'allow_always' },
    { optionId: 'allow_once', kind: 'allow_once' },
  ]
  assert.deepEqual(opencodePermissionOutcome('allow', options), { outcome: 'selected', optionId: 'allow_once' })
  assert.deepEqual(opencodePermissionOutcome('deny', options), { outcome: 'cancelled' })
  assert.deepEqual(opencodePermissionOutcome('allow', [{ optionId: 'allow-always', kind: 'allow_always' }]), { outcome: 'cancelled' })
  assert.deepEqual(opencodePermissionOutcome('allow', [{ optionId: 'allow-always', kind: 'allow_once' }]), { outcome: 'cancelled' })
  assert.deepEqual(opencodePermissionOutcome('allow', [{ optionId: 'allow_once', kind: 'allow_always' }]), { outcome: 'cancelled' })
})

test('adapter conformance requires observed checks and produces bounded receipts', () => {
  const adapter = createAcpRuntimeAdapter({ runtime: 'opencode', command: 'opencode' })
  assert.equal(validateRuntimeAdapter(adapter).ok, true)
  assert.equal(runRuntimeAdapterConformance(adapter, {}).code, 'no_observed_checks')
  assert.equal(runRuntimeAdapterConformance(adapter, { checks: ['acp_initialize', 'session_lifecycle'], observedAt: '2026-08-05' }).ok, true)
  assert.equal(adapterFailureReceipt({ runtime: 'opencode', check: 'x', code: 'bad', detail: 'a'.repeat(600) }).detail.length, 500)
})

test('compatibility profiles require exact version and observed ACP lifecycle, not catalog presence', () => {
  const unverified = createCompatibilityProfile({ runtime: 'opencode', runtimeVersion: '1.18.13', modelId: 'provider/model', role: 'ordinary', platform: 'darwin', observedAt: '2026-08-05', checks: ['model_catalog'] })
  assert.equal(unverified.verified, false)
  assert.equal(projectCompatibilityProfile(unverified).verified, false)
  const verified = createCompatibilityProfile({ runtime: 'opencode', runtimeVersion: '1.18.13', modelId: 'provider/model', role: 'ordinary', platform: 'darwin', observedAt: '2026-08-05', checks: ['acp_initialize', 'session_lifecycle'] })
  assert.equal(verified.verified, true)
})

test('OpenCode ACP session isolates a client per lane, supports permission, cancel, resume, and crash boundaries', async () => {
  const eventsA = []; const eventsB = []
  const common = { command: process.execPath, args: [fake], cwd: process.cwd(), lazy: true }
  const a = startOpenCodeSession({ ...common, onEvent: (event) => eventsA.push(event), requestPermission: async () => 'allow' })
  const b = startOpenCodeSession({ ...common, onEvent: (event) => eventsB.push(event), requestPermission: async () => 'deny' })
  assert.equal(a.sendTurn('permission'), true)
  assert.equal(b.sendTurn('permission'), true)
  await waitFor(() => eventsA.some((event) => event.kind === 'result') && eventsB.some((event) => event.kind === 'result'))
  assert.equal(eventsA.filter((event) => event.kind === 'assistant_stream').length > 0, true)
  assert.equal(eventsB.filter((event) => event.kind === 'assistant_stream').length > 0, true)
  // The fake server deterministically reuses its local session id, so the two
  // independent result streams are the isolation proof rather than id entropy.
  assert.equal(a.started && b.started, true)
  assert.equal(a.setModel('unverified/model'), false)
  assert.equal(a.sendTurn('wait'), true)
  await waitFor(() => a.turnActive)
  await a.abort()
  await waitFor(() => eventsA.some((event) => event.kind === 'result' && event.subtype === 'aborted'))
  a.end(); b.end()

  const resumed = startOpenCodeSession({ ...common, resume: 'fake-resume', onEvent: () => {} })
  resumed.warm(); await waitFor(() => resumed.started); resumed.end()
  const crashEvents = []
  const crashed = startOpenCodeSession({ ...common, onEvent: (event) => crashEvents.push(event) })
  crashed.sendTurn('crash'); await waitFor(() => crashEvents.some((event) => event.kind === 'error')); crashed.end()
})
