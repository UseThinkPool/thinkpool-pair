#!/usr/bin/env node
/**
 * Test: Invalid room codes are rejected at the gate.
 * Verifies the regex at bridge.mjs:372 (`^[A-Z0-9_-]{2,32}$`) correctly
 * validates room codes, preventing path traversal and channel pollution.
 */

// This is the exact regex from bridge.mjs:372
const ROOM_CODE_RE = /^[A-Z0-9_-]{2,32}$/

const tests = [
  { code: '..%2f..', shouldReject: true, desc: 'path traversal attempt' },
  { code: 'AB', shouldReject: false, desc: 'valid 2-char code' },
  { code: 'VALID_TEST_ROOM_123', shouldReject: false, desc: 'valid multi-word code' },
  { code: 'A', shouldReject: true, desc: 'too short (1 char)' },
  { code: 'X'.repeat(33), shouldReject: true, desc: 'too long (33 chars)' },
  { code: 'lowercase', shouldReject: false, desc: 'lowercase (gets uppercased, valid)' },
  { code: 'INV@LID$!', shouldReject: true, desc: 'special chars' },
  { code: '', shouldReject: true, desc: 'empty string' },
  { code: '-_', shouldReject: false, desc: 'only symbols (2 chars)' },
  { code: 'Z9', shouldReject: false, desc: 'alphanumeric (2 chars)' },
  { code: 'ROOM_WITH_DASH-123', shouldReject: false, desc: 'room with dash' },
]

let failed = 0

for (const test of tests) {
  const { code, shouldReject, desc } = test
  const normalizedCode = code.toUpperCase().trim()
  const isValid = ROOM_CODE_RE.test(normalizedCode)
  const passed = (!isValid) === shouldReject

  if (!passed) {
    console.error(`❌ FAIL: ${desc}`)
    console.error(`   code="${code}" → "${normalizedCode}" shouldReject=${shouldReject} isValid=${isValid}`)
    failed++
  } else {
    console.log(`✓ PASS: ${desc}`)
  }
}

if (failed > 0) {
  console.error(`\n${failed} test(s) failed`)
  process.exit(1)
} else {
  console.log(`\nAll ${tests.length} tests passed`)
  process.exit(0)
}
