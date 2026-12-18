// Native Claude Code recaps in thinkpool rooms.
//
// Claude Code ships two recap surfaces: the `/recap` command ("Generate a
// one-line session recap now", supportsNonInteractive) and the interactive
// "away summary" shown when a person returns after 5+ minutes. The bridge has
// no terminal focus, so the room supplies the return signal and the bridge runs
// the SAME native `/recap` on a throwaway fork of the lane's session:
// resume + forkSession + persistSession:false. The live lane gets no extra
// turn, no turn revision, no push or worker-completion side effects, and its
// transcript file is untouched. While the prompt cache is warm the fork costs
// about what an in-session recap costs (measured ~$0.006 on Haiku), which is
// why automatic recaps, like Claude Code's own, only run on a warm session.

export const RECAP = Object.freeze({
  // Claude Code's away summary waits for 5+ minutes away.
  awayMinMs: 5 * 60 * 1000,
  // Skip automatic recaps when the lane's last activity is older than this: the
  // prompt cache has likely expired and a recap would re-read the whole
  // transcript at full price. Manual /recap ignores it.
  warmWindowMs: 50 * 60 * 1000,
  timeoutMs: 60 * 1000,
  maxChars: 600,
  // A person may re-run /recap, but not faster than this per lane.
  manualCooldownMs: 60 * 1000,
})

// Native CLI texts that mean "no recap" (current and newer Claude Code builds).
const REFUSAL = /^(?:recap cancelled|couldn'?t generate a recap|nothing to recap|\/recap only runs when you ask)|can'?t request it|send a message first/i

/**
 * Decide whether a lane may produce a recap now. Pure.
 * @returns {{ ok: true } | { ok: false, code: string, message: string }}
 */
export function recapDecision ({ reason = 'manual', runtime, sessionId, nativeRecap = null, hostHeld = false, turnActive = false, inFlight = false, turnRev = 0, lastRecapTurnRev = 0, lastRecapAt = 0, lastActivityAt = 0, since = 0, now = Date.now() } = {}) {
  const no = (code, message) => ({ ok: false, code, message })
  if (runtime !== 'claude') return no('runtime', 'Recaps are available in Claude terminals.')
  // `nativeRecap` is the lane's own init slash-command list: false means this
  // Claude Code build has no /recap, and a headless unknown slash would fall
  // through to the model. null (not booted yet) defers to the output check.
  if (nativeRecap === false) return no('unsupported', 'This Claude Code version has no native /recap.')
  if (!sessionId) return no('no_session', 'Nothing to recap yet: this terminal has no conversation.')
  if (inFlight) return no('in_flight', 'A recap is already being written for this terminal.')
  if (hostHeld) return no('host_held', 'This machine is short on memory; try again shortly.')
  if (reason === 'away') {
    if (turnActive) return no('busy', 'The terminal is still working.')
    if (!(Number(turnRev) > Number(lastRecapTurnRev))) return no('no_new_work', 'Nothing new since the last recap.')
    const last = Number(lastActivityAt) || 0
    // Only work that SETTLED while the person was gone. The bridge's own settle
    // time decides, never the client's bookkeeping of received frames.
    if (!(last > (Number(since) || 0))) return no('watched', 'No work finished while you were away.')
    if (now - last > RECAP.warmWindowMs) return no('cold', 'The session cache is cold; run /recap to recap it anyway.')
  } else if (now - (Number(lastRecapAt) || 0) < RECAP.manualCooldownMs) {
    return no('cooldown', 'A recap was just written; try again in a minute.')
  }
  return { ok: true }
}

/** Highest turn revision already recapped in a lane log (survives restarts). */
export function lastRecappedTurnRev (log = []) {
  let max = 0
  for (const event of Array.isArray(log) ? log : []) if (event?.kind === 'recap') max = Math.max(max, Number(event.turnRev) || 0)
  return max
}

/** Serial runner: at most one recap fork process on the host at a time. */
export function createRecapQueue () {
  let tail = Promise.resolve()
  return (job) => {
    const run = tail.then(job, job)
    tail = run.then(() => {}, () => {})
    return run
  }
}

export function normalizeRecapText (text) {
  const clean = String(text || '')
    .replace(/\s*\(disable recaps in \/config\)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return ''
  return clean.length > RECAP.maxChars ? `${clean.slice(0, RECAP.maxChars - 1).trimEnd()}…` : clean
}

/**
 * Run Claude Code's native /recap against a throwaway fork of `sessionId`.
 * `queryImpl` is the Agent SDK `query` (injected for tests).
 * @returns {Promise<{ ok: true, text: string } | { ok: false, message: string }>}
 */
export async function runNativeRecap ({ queryImpl, sessionId, cwd, model, env, humanRequested = false, timeoutMs = RECAP.timeoutMs } = {}) {
  if (typeof queryImpl !== 'function') return { ok: false, message: 'recap runtime unavailable' }
  const abortController = new AbortController()
  const timer = setTimeout(() => abortController.abort(), timeoutMs)
  let text = ''
  let failure = ''
  let local = false
  // A person typing /recap is stamped as human (truthful provenance; newer CLIs
  // gate /recap on it). Automatic away recaps are program-initiated and are NOT
  // stamped: if a CLI refuses them, the refusal is dropped below.
  async function * prompt () {
    yield { type: 'user', message: { role: 'user', content: '/recap' }, parent_tool_use_id: null, session_id: '', ...(humanRequested ? { origin: { kind: 'human' } } : {}) }
  }
  try {
    const q = queryImpl({
      prompt: prompt(),
      options: {
        cwd,
        ...(model ? { model } : {}),
        ...(env ? { env } : {}),
        resume: sessionId,
        forkSession: true,
        persistSession: false,
        // The fork needs only the transcript. No host settings, hooks or MCP
        // servers: faster boot and no side effects from the user's config.
        settingSources: [],
        mcpServers: {},
        strictMcpConfig: true,
        permissionMode: 'default',
        canUseTool: async () => ({ behavior: 'deny', message: 'Recap forks never run tools.' }),
        abortController,
      },
    })
    for await (const message of q) {
      if (message?.type === 'assistant' && Array.isArray(message.message?.content)) {
        // The native command answers locally (model "<synthetic>"); a real model
        // id means the slash fell through to inference, which is not a recap.
        if (message.message.model !== '<synthetic>') { failure = 'not a native recap'; continue }
        const blockText = message.message.content.filter((block) => block?.type === 'text').map((block) => block.text).join(' ')
        if (blockText.trim()) { text = blockText; local = true }
      }
      if (message?.type === 'result') {
        if (message.is_error || (message.subtype && message.subtype !== 'success')) failure = String(message.result || message.subtype || 'recap failed')
        else if (Number(message.num_turns) > 0) failure = 'not a native recap'
        else if (typeof message.result === 'string' && message.result.trim()) { text = message.result; local = true }
        break
      }
    }
  } catch (error) {
    failure = abortController.signal.aborted ? 'recap timed out' : String(error?.message || error)
  } finally {
    clearTimeout(timer)
  }
  const clean = normalizeRecapText(text)
  if (failure || !clean || !local) return { ok: false, message: failure || 'Claude Code returned an empty recap.' }
  if (REFUSAL.test(clean)) return { ok: false, message: clean }
  return { ok: true, text: clean }
}
