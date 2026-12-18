// Native terminal titles: every structured runtime names its own session, so the
// bridge reads (Claude, Hermes) or asks for (Codex) that title instead of sending
// room text to a separate managed naming model.
//
// - Claude Code appends `{"type":"ai-title","aiTitle":"..."}` to the session
//   JSONL shortly after the first prompt. There is no stream event, so the bridge
//   polls the transcript file a bounded number of times.
// - Hermes (ACP) auto-titles after the first reply and sends a
//   `session_info_update` with `title`; hermes-event-mapper forwards it.
// - Codex App Server does not title threads (only Codex's interactive TUI does,
//   client-side). Mirror the TUI: a throwaway ephemeral thread on the lane's own
//   account generates the title, and the real thread is named via
//   `thread/name/set`. The ephemeral thread itself refuses metadata updates.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const MAX_TITLE_SCAN_BYTES = 4 * 1024 * 1024
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function claudeConfigDir(env = process.env) {
  return env?.CLAUDE_CONFIG_DIR || path.join(env?.HOME || os.homedir(), '.claude')
}

// Claude Code's project directory name: every non-alphanumeric char becomes '-'.
export function claudeProjectDirName(cwd) {
  return String(cwd || '').replace(/[^a-zA-Z0-9]/g, '-')
}

function findClaudeTranscript({ sessionId, configDir, cwd, fsImpl }) {
  const projects = path.join(configDir, 'projects')
  const file = `${sessionId}.jsonl`
  if (cwd) {
    const direct = path.join(projects, claudeProjectDirName(cwd), file)
    if (fsImpl.existsSync(direct)) return direct
  }
  let dirs = []
  try { dirs = fsImpl.readdirSync(projects) } catch { return null }
  for (const dir of dirs) {
    const candidate = path.join(projects, dir, file)
    if (fsImpl.existsSync(candidate)) return candidate
  }
  return null
}

// Latest Claude Code auto-generated title for a session, or null. Ignores
// user-set /rename titles and never falls back to the first prompt.
export function readClaudeAiTitle({ sessionId, configDir = claudeConfigDir(), cwd = null, fsImpl = fs } = {}) {
  if (!sessionId || !UUID_RE.test(String(sessionId))) return null
  const file = findClaudeTranscript({ sessionId: String(sessionId), configDir, cwd, fsImpl })
  if (!file) return null
  let text
  try {
    const fd = fsImpl.openSync(file, 'r')
    try {
      const buffer = Buffer.alloc(MAX_TITLE_SCAN_BYTES)
      const read = fsImpl.readSync(fd, buffer, 0, buffer.length, 0)
      text = buffer.toString('utf8', 0, read)
    } finally {
      fsImpl.closeSync(fd)
    }
  } catch {
    return null
  }
  let title = null
  for (const line of text.split('\n')) {
    if (!line.includes('"ai-title"')) continue
    try {
      const row = JSON.parse(line)
      if (row?.type === 'ai-title' && typeof row.aiTitle === 'string' && row.aiTitle.trim()) title = row.aiTitle.trim()
    } catch { /* partial trailing line */ }
  }
  return title
}

export const CLAUDE_TITLE_POLL_MS = Object.freeze([4000, 8000, 15000, 25000, 40000, 60000, 90000, 120000, 180000])

// Poll for Claude's own title. A cold lazy lane can take tens of seconds before
// the query (and therefore the transcript) exists, hence the long tail.
export function watchClaudeAiTitle({
  getSessionId,
  getCwd = () => null,
  configDir,
  onTitle,
  shouldStop = () => false,
  delays = CLAUDE_TITLE_POLL_MS,
  read = readClaudeAiTitle,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  let index = 0
  let timer = null
  let stopped = false
  const stop = () => {
    stopped = true
    if (timer) clearTimer(timer)
    timer = null
  }
  const tick = () => {
    timer = null
    if (stopped || shouldStop()) return stop()
    const sessionId = getSessionId?.()
    const title = sessionId ? read({ sessionId, configDir, cwd: getCwd?.() || null }) : null
    if (title) {
      stop()
      try { onTitle?.(title) } catch { /* consumer isolation */ }
      return
    }
    schedule()
  }
  const schedule = () => {
    if (stopped || index >= delays.length) return stop()
    const previous = index > 0 ? delays[index - 1] : 0
    const wait = Math.max(0, delays[index] - previous)
    index++
    timer = setTimer(tick, wait)
    timer?.unref?.()
  }
  schedule()
  return { stop }
}

// Same instructions as Codex's TUI title generator (tui/src/app/thread_title.rs).
export function codexTitlePrompt(task) {
  return [
    'Generate a concise, single-line task title of at most 40 characters and under five words where possible.',
    'Start with an imperative verb. Capitalize only the first word unless the user\'s language, proper nouns, acronyms, or code terms require otherwise.',
    'Preserve ticket references exactly. Write in the user\'s language. Do not use quotes, markdown, or trailing punctuation. Do not answer the request.',
    'User request:',
    String(task || ''),
  ].join('\n')
}

// Pick the title model from the account's own catalog. Hardcoded ids fail with
// `model_not_in_accessible_catalog` on accounts whose catalog differs.
export function pickCodexTitleModel({ laneModel, models = [] } = {}) {
  const list = Array.isArray(models) ? models : []
  const ids = list.map((entry) => entry?.id || entry?.model).filter(Boolean)
  if (laneModel && (!ids.length || ids.includes(laneModel))) return laneModel
  const preferred = list.find((entry) => entry?.isDefault) || list[0]
  return preferred?.id || preferred?.model || laneModel || null
}

// One throwaway ephemeral Codex thread that returns a title string, or null.
// Runs in its own short-lived App Server so none of its notifications can reach
// the lane's transcript.
export async function generateCodexTitle({
  task,
  laneModel = null,
  cwd = os.tmpdir(),
  env = process.env,
  args,
  appServerFactory,
  timeoutMs = 45000,
} = {}) {
  if (!task || typeof appServerFactory !== 'function') return null
  let text = ''
  let deltaText = ''
  let threadId = null
  const server = appServerFactory({
    cwd,
    env,
    ...(args ? { args } : {}),
    onNotification: (method, params) => {
      if (!threadId || params?.threadId !== threadId) return
      if (method === 'item/agentMessage/delta' && typeof params?.delta === 'string') deltaText += params.delta
      if (method === 'item/completed' && params?.item?.type === 'agentMessage' && typeof params.item.text === 'string') text = params.item.text
    },
    onServerRequest: async () => ({ decision: 'decline' }),
  })
  let timer = null
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs)
    timer.unref?.()
  })
  const run = (async () => {
    await server.start()
    let models = []
    try {
      const listed = await server.request('model/list', {}, 5000)
      models = Array.isArray(listed?.data) ? listed.data : []
    } catch { /* lane model alone */ }
    const model = pickCodexTitleModel({ laneModel, models })
    const started = await server.request('thread/start', {
      cwd,
      ephemeral: true,
      sandbox: 'read-only',
      approvalPolicy: 'never',
      ...(model ? { model } : {}),
    }, 10000)
    threadId = started?.thread?.id || started?.threadId || null
    if (!threadId) return null
    const turnId = await server.startTurn({ threadId, input: codexTitlePrompt(task), effort: 'low', ...(model ? { model } : {}) })
    await server.waitForTurn(turnId)
    return (text || deltaText).trim() || null
  })().catch(() => null)
  try {
    return await Promise.race([run, deadline])
  } finally {
    clearTimeout(timer)
    try { server.end() } catch { /* already closed */ }
  }
}
