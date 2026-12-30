// Runtime-specific bridge-restart recovery.
//
// Claude and Codex have no idle "ready" event: a resumed Claude process reports its init only
// after the first message arrives (measured 2026-12-30 with a killed turn: 70 s without init,
// then an answer 3 s after "continue"). Sending IS what wakes them, and their input queue
// holds the message until the process reads it. ACP runtimes do report a ready session, so
// their continue waits for that event.
const wakesOnSend = (runtime) => !runtime || runtime === 'claude' || runtime === 'codex'

export function sendInterruptedContinue(entry) {
  if (!entry) return false
  entry.pendingAutoResume = false
  try { return entry.session?.sendTurn?.('continue') !== false }
  catch { return false }
}

// A text recap is the fallback when the native thread cannot be resumed. Sending it is
// what starts the fresh process. Consume atomically, but restore it
// if delivery was refused so the next human turn can still prepend the context.
export function dispatchPendingRecap(entry) {
  const recap = typeof entry?.pendingRecap === 'string' ? entry.pendingRecap : ''
  if (!recap.trim()) return false
  entry.pendingRecap = null
  try { entry.flush?.() } catch { /* best effort */ }
  try {
    if (entry.session?.sendTurn?.(recap) === false) {
      entry.pendingRecap = recap
      return false
    }
    return true
  } catch {
    entry.pendingRecap = recap
    return false
  }
}

// Continue an interrupted turn by itself, but not forever: a turn that keeps taking the
// bridge down (or restarts it) would loop. A message from a person starts the count again.
export function autoContinueAllowed(log, max = 3) {
  let restarts = 0
  for (let i = (log?.length || 0) - 1; i >= 0; i--) {
    const e = log[i]
    if (e?.kind === 'you' && !e.recovered) break
    if (e?.kind !== 'result') continue
    if (!e.recovered) break
    restarts++
  }
  return restarts < max
}

export function armInterruptedResume(entry) {
  if (!entry?.session) return 'unavailable'
  if (wakesOnSend(entry.runtime)) return sendInterruptedContinue(entry) ? 'sent' : 'unavailable'
  entry.pendingAutoResume = true
  return 'armed'
}

export function recoverInterruptedTurn(entry, { resumable = false, recap = '' } = {}) {
  if (!entry?.session) return 'unavailable'
  if (resumable) return armInterruptedResume(entry)
  if (!String(recap || '').trim()) return 'unavailable'
  entry.pendingRecap = String(recap)
  if (wakesOnSend(entry.runtime)) return dispatchPendingRecap(entry) ? 'recap-sent' : 'unavailable'
  return 'recap-armed'
}

export function isMissingResumeError(message) {
  return /No conversation found|no rollout found for thread id|thread\/resume[^\n]*failed[^\n]*no rollout/i.test(String(message || ''))
}

export function shouldAttemptNativeResume(record, { canResume = () => false, codexThreadCanResume = () => true } = {}) {
  if (!record?.sessionId) return false
  // Hermes has an explicit, non-replaying ACP resume request that fails loudly
  // when identity is gone. Always ask the runtime instead of silently aging the
  // identity out under Claude's historical local freshness heuristic.
  if (record.runtime === 'hermes') return true
  return canResume(record) && (record.runtime !== 'codex' || codexThreadCanResume(record.sessionId))
}

// Bound the stale-native-thread self-heal at the ownership seam. The old entry is
// marked before teardown/reopen so duplicate error delivery can never fork another
// process. `reopen` returns the new structured entry; Codex consumes the recap
// immediately because a fresh exec has no idle init event.
export function recoverMissingResumeOnce(entry, { message, recap = '', reopen } = {}) {
  // Hermes ACP session identity is part of the lane contract. If native resume
  // fails, surfacing that failure is safer than silently replacing the session
  // with a recap-backed fresh identity.
  if (!entry || entry.runtime === 'hermes' || entry.recovered || !isMissingResumeError(message)) return { recovered: false, delivery: 'ignored' }
  entry.recovered = true
  try { entry.session?.end?.() } catch { /* already dead */ }
  let recovered = null
  try { recovered = reopen?.(String(recap || '')) || null } catch { /* caller surfaces reopen failure */ }
  if (!recovered) return { recovered: true, delivery: 'unavailable', entry: null }
  return {
    recovered: true,
    delivery: recoverInterruptedTurn(recovered, { resumable: false, recap }),
    entry: recovered,
  }
}

// A real person speaking always wins the race. Otherwise a human turn that starts a
// cold Claude/Codex runtime can trigger its init event and enqueue a stale second
// `continue` behind the person's actual request.
export function supersedeInterruptedResume(entry) {
  if (!entry) return false
  const queued = !!entry.pendingInterruptedRecovery
  entry.pendingInterruptedRecovery = null
  if (!entry.pendingAutoResume) return queued
  entry.pendingAutoResume = false
  return true
}
