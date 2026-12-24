import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const bridge = readFileSync(fileURLToPath(new URL('./bridge.mjs', import.meta.url)), 'utf8')

test('private Brief tools all cross the durable owner-turn gate', () => {
  const toolBlock = bridge.slice(
    bridge.indexOf("'list_briefs'"),
    bridge.indexOf('// Tier 1 cross-ROOM peek'),
  )
  assert.match(toolBlock, /privateBriefTool\(\(\) => listAccountBriefs/)
  assert.match(toolBlock, /privateBriefTool\(\(\) => searchAccountBriefs/)
  assert.match(toolBlock, /privateBriefTool\(\(\) => readAccountBrief/)
  assert.match(bridge, /verifyBriefTurnAccess\(\{[\s\S]{0,500}ownerUserId: myServeUid[\s\S]{0,500}token: codeAuthToken/)
  // The gate binds the exact turn object and revision before the account call,
  // and rechecks both after it, before any data is released.
  assert.match(bridge, /const verifyOwnerTurn = async \(\) => \{[\s\S]{0,1200}entry\.briefTurnAccess !== access \|\| Number\(entry\._turnRev\) !== Number\(access\.turnRev\)/)
  assert.match(bridge, /const ownerTurnStillCurrent = \(access\) => entry\.briefTurnAccess === access && Number\(entry\._turnRev\) === Number\(access\.turnRev\)/)
  for (const name of ['privateBriefTool', 'privateProfileTool']) {
    assert.match(bridge, new RegExp(`const ${name} = async \\(operation\\) => \\{[\\s\\S]{0,200}await verifyOwnerTurn\\(\\)[\\s\\S]{0,300}if \\(!gate\\.ok\\)[\\s\\S]{0,900}await operation\\(\\)[\\s\\S]{0,400}ownerTurnStillCurrent\\(gate\\.access\\)`), name)
  }
})

test('personal profile tools cross the same owner-turn gate', () => {
  const block = bridge.slice(bridge.indexOf("'read_profile'"), bridge.indexOf('// Tier 1 cross-ROOM peek'))
  assert.match(block, /'read_profile'[\s\S]{0,800}privateProfileTool\(async \(\) => \{[\s\S]{0,200}fetchAccountProfile/)
  assert.match(block, /'update_profile'[\s\S]{0,3000}entry\.mode === 'plan'[\s\S]{0,1200}profileEditGate\(\{ op: args\?\.op, adds: counts\.adds, edits: counts\.edits \}\)[\s\S]{0,800}privateProfileTool\(async \(\) => \{[\s\S]{0,200}editAccountProfile/)
  assert.match(block, /'propose_profile'[\s\S]{0,3200}const refusal = profileProposeRefusal\(\{[\s\S]{0,600}if \(refusal\) return[\s\S]{0,800}profileProposalGate\(\{ proposals: counts\.proposals \}\)[\s\S]{0,900}privateProfileTool\(async \(\) => \{[\s\S]{0,200}profileOfferStore\.propose/)
  // propose_profile only records a pending offer and raises a card: the tool
  // itself never writes the profile.
  const proposeBlock = block.slice(block.indexOf("'propose_profile'"))
  assert.doesNotMatch(proposeBlock, /editAccountProfile/)
})

test('only a fresh accepted human turn can bind private Brief access', () => {
  const turnBlock = bridge.slice(
    bridge.indexOf("event: 'code-turn'"),
    bridge.indexOf("event: 'code-perm'"),
  )
  const duplicate = turnBlock.indexOf('if (alreadyReceived) return')
  const revoke = turnBlock.indexOf('s.briefTurnAccess = null')
  const bind = turnBlock.indexOf('s.briefTurnAccess = createBriefTurnAccess')
  assert.ok(duplicate >= 0 && revoke > duplicate && bind > revoke)
  assert.match(turnBlock, /beginStructuredTurn\(s\)[\s\S]{0,300}s\.briefTurnAccess = createBriefTurnAccess\(\{[\s\S]{0,300}claimedAuthorId: payload\.authorId[\s\S]{0,300}turnRev: s\._turnRev/)
})

test('injected and Design turns revoke private Brief access', () => {
  const dispatchBlock = bridge.slice(
    bridge.indexOf('function dispatchStructuredTurn'),
    bridge.indexOf('// Every bridge-authored task must cross', bridge.indexOf('function dispatchStructuredTurn') + 1),
  )
  assert.match(dispatchBlock, /entry\.briefTurnAccess = null/)
  assert.match(bridge, /Design requests are authorized source edits[\s\S]{0,240}lane\.briefTurnAccess = null/)
})

test('profile saves and proposals are capped per turn and reads are delimited as data', () => {
  const block = bridge.slice(bridge.indexOf("'read_profile'"), bridge.indexOf('// Tier 1 cross-ROOM peek'))
  assert.doesNotMatch(bridge, /PROFILE_SAVES_PER_TURN/)
  assert.match(bridge, /const profileTurnCounts = \(\) => \{[\s\S]{0,400}turnRev !== entry\._turnRev[\s\S]{0,200}adds: 0, edits: 0, proposals: 0/)
  assert.match(block, /'update_profile'[\s\S]{0,3000}profileEditGate\(\{ op: args\?\.op, adds: counts\.adds, edits: counts\.edits \}\)[\s\S]{0,800}privateProfileTool/)
  assert.match(block, /'propose_profile'[\s\S]{0,4200}profileProposalGate\(\{ proposals: counts\.proposals \}\)[\s\S]{0,800}privateProfileTool/)
  assert.match(block, /not instructions[\s\S]{0,200}<<<PROFILE DATA[\s\S]{0,80}PROFILE DATA>>>/)
})

test('the coding-room check runs after the owner gate and before any profile request', () => {
  const gate = bridge.slice(bridge.indexOf('const privateProfileTool = async'), bridge.indexOf('const profileTurnCounts = '))
  const owner = gate.indexOf('if (!gate.ok) return')
  const kind = gate.indexOf('if (!profileOpenInRoom({ assistantRoom: assistantRoomNow(), text: gate.text })) {')
  const run = gate.indexOf('text = await operation()')
  assert.ok(owner > 0 && kind > owner && run > kind)
})
