import assert from 'node:assert/strict'
import test from 'node:test'
import { createHostMemoryGuard, memoryDecision, parseLinuxMemAvailable, parseMacMemoryPressure } from './host-memory.mjs'

test('parses the real macOS memory_pressure signal', () => {
  assert.equal(parseMacMemoryPressure('System-wide memory free percentage: 7%\n'), 7)
  assert.equal(parseMacMemoryPressure('garbage'), null)
})

test('parses Linux MemAvailable instead of treating page cache as unavailable', () => {
  assert.deepEqual(parseLinuxMemAvailable('MemTotal:       16384000 kB\nMemAvailable:    768000 kB\n'), {
    availableBytes: 768000 * 1024,
    totalBytes: 16384000 * 1024,
    source: 'proc-meminfo',
  })
})

test('macOS blocks at critical pressure and uses hysteresis before reopening', () => {
  const low = memoryDecision({ availablePercent: 8, source: 'macos-memory-pressure' })
  assert.equal(low.ok, false)
  assert.equal(memoryDecision({ availablePercent: 10, source: 'macos-memory-pressure' }, { blocked: true }).ok, false)
  assert.equal(memoryDecision({ availablePercent: 12, source: 'macos-memory-pressure' }, { blocked: true }).ok, true)
})

test('portable fallback requires both a low ratio and a small absolute reserve', () => {
  const gib = 1024 ** 3
  assert.equal(memoryDecision({ availableBytes: 400 * 1024 ** 2, totalBytes: 16 * gib, source: 'os-freemem' }).ok, false)
  assert.equal(memoryDecision({ availableBytes: 4 * gib, totalBytes: 128 * gib, source: 'os-freemem' }).ok, true)
})

test('probe failures fail open and an explicit kill switch disables admission', () => {
  const broken = createHostMemoryGuard({
    platform: 'darwin',
    execFile: () => { throw new Error('missing') },
    freeMemory: () => { throw new Error('missing') },
    totalMemory: () => { throw new Error('missing') },
  })
  assert.equal(broken('start an agent').ok, true)
  assert.equal(memoryDecision({ availablePercent: 1, source: 'macos-memory-pressure' }, { env: { TP_MEMORY_GUARD_OFF: '1' } }).ok, true)
})

test('guard returns an actionable refusal and caches the host probe', () => {
  let probes = 0
  let clock = 100
  const guard = createHostMemoryGuard({
    platform: 'darwin',
    now: () => clock,
    cacheMs: 5000,
    execFile: () => { probes++; return 'System-wide memory free percentage: 6%\n' },
  })
  const first = guard('start another agent runtime')
  const second = guard('spawn a room bridge')
  assert.equal(first.ok, false)
  assert.match(first.reason, /Existing lanes stay connected/)
  assert.equal(second.ok, false)
  assert.equal(probes, 1)
  clock += 5001
  guard('retry')
  assert.equal(probes, 2)
})
