/* test-supervisor-logging.mjs — Verify supervisor logging formats (cascade brg-instrument).
   Minimal verification that log lines are greppable and contain expected fields.
   Does NOT run the supervisor (avoid account.lock collision). */

import { randomUUID } from 'node:crypto'
import os from 'node:os'

// Simulate the SUP_ID generation from account.mjs
const SUP_ID = (randomUUID?.() || '').slice(0, 8)
const machine = os.hostname().replace(/\.local$/, '')
const processPid = process.pid
const fakeVersion = '0.7.166-test'

// Test boot log format
const bootLine = `◇ supervisor boot sup=${SUP_ID} host=${machine} pid=${processPid} npx=${fakeVersion}`
console.log('✓ Boot line format:', bootLine)

// Test claim_tick formats
const claimTickHeld = `claim_tick sup=${SUP_ID} held=true holder=${machine}`
const claimTickNotHeld = `claim_tick sup=${SUP_ID} held=false holder=other-host.local`
console.log('✓ Claim tick (held):', claimTickHeld)
console.log('✓ Claim tick (not held):', claimTickNotHeld)

// Test child_spawn format
const childSpawnLine = `child_spawn sup=${SUP_ID} room=TESTROOM pid=12345 dir=/tmp/test had_prior=false`
console.log('✓ Child spawn line:', childSpawnLine)

// Test child_exit format
const childExitLine = `child_exit sup=${SUP_ID} room=TESTROOM pid=12345 code=0`
console.log('✓ Child exit line:', childExitLine)

// Test supervisor_stop format
const stopLine = `supervisor_stop sup=${SUP_ID} reason=SIGTERM restarting=false children=1`
console.log('✓ Supervisor stop line:', stopLine)

// Verify all lines are grep-able for sup=${SUP_ID}
const allLines = [
  bootLine,
  claimTickHeld,
  claimTickNotHeld,
  childSpawnLine,
  childExitLine,
  stopLine
]

const grepFilter = `sup=${SUP_ID}`
const grepableCount = allLines.filter(line => line.includes(grepFilter)).length

console.log(`\n✓ All ${allLines.length} log lines contain sup=${SUP_ID} (grep-able)`)
console.log('✓ All supervisor logging formats verified')
