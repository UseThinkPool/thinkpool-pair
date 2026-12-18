import { buildRecapFromLog } from './recap.mjs'

export const SIDE_RECAP_CAP = 12_000

export const SIDE_ROLE_PROMPT = `You are a thinkpool side lane attached to a main terminal.
Focus first on reading, searching, comparing, and answering the side task. You are a full agent and share the main terminal's working directory, so coordinate through thinkpool Peer before changing files that another lane may be editing. Do not make edits unless a person explicitly asks for them in this side lane. Keep the investigation self-contained; the main terminal receives nothing until a person chooses Bring to main.`

export const SIDE_HANDOFF_PROMPT = `Prepare a compact handoff for the main terminal now.
Return only the handoff. Include: conclusion, strongest evidence, files changed or artifacts produced, and any unresolved question or recommended next action. Do not continue the investigation and do not address the reader conversationally.`

export const SIDE_MAIN_TURN_PROMPT = `A room member chose Bring to main.
Read the side-lane handoff below, incorporate the relevant findings into the main lane's current work, and respond now. If the handoff recommends a next step that is already authorized and in scope, take it; otherwise explain the concrete impact on the current work.`

export function sideSnapshot(log) {
  return buildRecapFromLog(Array.isArray(log) ? log : [], SIDE_RECAP_CAP, { reason: 'side', includeCheckpoint: false })
}

export function assistantTextSince(log, afterSeq = 0) {
  const chunks = []
  for (const event of Array.isArray(log) ? log : []) {
    if (event?.kind !== 'assistant') continue
    if (Number.isFinite(afterSeq) && Number.isFinite(event.seq) && event.seq <= afterSeq) continue
    for (const block of Array.isArray(event.blocks) ? event.blocks : []) {
      if (block?.type === 'text' && String(block.text || '').trim()) chunks.push(String(block.text).trim())
    }
  }
  return chunks.join('\n\n').trim()
}

export function sideContextBlock({ sideId, sideName, task, summary }) {
  const label = String(sideName || 'Side lane').trim()
  const ref = String(sideId || '').slice(0, 8)
  const lines = [
    `--- side-lane handoff: ${label}${ref ? ` (${ref})` : ''} ---`,
    task ? `Task: ${String(task).trim()}` : '',
    String(summary || '').trim(),
    '--- end side-lane handoff ---',
  ]
  return lines.filter(Boolean).join('\n')
}

export function appendSideContext(contexts, context, cap = 4) {
  if (!context) return Array.isArray(contexts) ? contexts.slice(-cap) : []
  return [...(Array.isArray(contexts) ? contexts : []), context].slice(-cap)
}

export function sideMainTurnPrompt(contexts) {
  const handoffs = (Array.isArray(contexts) ? contexts : []).filter(Boolean)
  if (!handoffs.length) return ''
  return `${SIDE_MAIN_TURN_PROMPT}\n\n${handoffs.join('\n\n')}`
}

export function dispatchSideContexts({ contexts, busy, sendTurn }) {
  const pending = (Array.isArray(contexts) ? contexts : []).filter(Boolean).slice(-4)
  if (!pending.length || busy || typeof sendTurn !== 'function') return { dispatched: false, pending }
  const prompt = sideMainTurnPrompt(pending)
  try {
    if (sendTurn(prompt) === false) return { dispatched: false, pending }
  } catch {
    return { dispatched: false, pending }
  }
  return { dispatched: true, pending: [] }
}
