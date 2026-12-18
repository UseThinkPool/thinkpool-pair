// Shared delivery contract for structured agents running inside thinkpool Code.
// Claude receives this in its system prompt; all runtimes receive a compact
// per-turn invariant plus the full contract at session start and after a reset.
// Keep runtime-specific mechanics in their own drivers;
// the Cascade contract below is a cross-runtime thinkpool workflow
// about available capabilities and how finished work reaches the people.
// One canonical intent → capability router for every structured runtime. Tool
// schemas still carry their detailed argument contracts; this compact registry
// tells a fresh agent WHEN thinkpool expects each capability without requiring
// the people in the room to know a tool name or summon word.
import { THINKPOOL_CAPABILITY_ROUTES, THINKPOOL_PROMPT_BUNDLE, thinkPoolCapabilityContract } from './thinkpool-prompt-contracts.mjs'
import { buildContextManifest, formatRoomContextProjection } from './context-contract.mjs'

export { THINKPOOL_CAPABILITY_ROUTES, THINKPOOL_PROMPT_BUNDLE }

export const THINKPOOL_ROUTED_TOOLS = Object.freeze([
  ...new Set(THINKPOOL_CAPABILITY_ROUTES.flatMap((route) => route.tools)),
])

// A route marked `"scope": "triggered"` is omitted from the always-on DEFAULT
// ROUTING block and appears only in turn guidance when its trigger matches. Use
// it for tools that exist in few lanes (propose_skill is Claude-only), so they
// do not spend every runtime's base instruction budget.
export function renderThinkPoolCapabilityRoutes(routes = THINKPOOL_CAPABILITY_ROUTES.filter((route) => route.scope !== 'triggered')) {
  return routes.map((route) => `${route.id}: ${route.id === 'work-routing' ? THINKPOOL_CASCADE_RULE : route.rule}`).join(' ')
}

export const THINKPOOL_RUNTIME_AUTHORITY_RULE = thinkPoolCapabilityContract('runtime-authority').globalPrompt

export const THINKPOOL_TURN_SCOPE_RULE = thinkPoolCapabilityContract('turn-scope-authority').globalPrompt

export const THINKPOOL_WRITING_STYLE_RULE = thinkPoolCapabilityContract('brand-writing').globalPrompt

export const THINKPOOL_ATTACHED_IMAGE_RULE = 'ATTACHED IMAGES: when the current person message includes one or more image attachments, inspect those attachments directly. Treat screenshots, camera photos, and every other supported image attachment identically. Never search a host screenshot directory or ask where the image came from.'

export const THINKPOOL_CASCADE_RULE = thinkPoolCapabilityContract('work-routing').expandedPrompt

export const THINKPOOL_AGENT_CONTRACT = [
  THINKPOOL_TURN_SCOPE_RULE,
  THINKPOOL_WRITING_STYLE_RULE,
  THINKPOOL_ATTACHED_IMAGE_RULE,
  'thinkpool-FIRST OPERATING CONTRACT (authoritative): thinkpool room capabilities are your normal operating surface, not optional enrichment. Before acting on every request, infer which exposed thinkpool capabilities materially improve room visibility, coordination, delivery, or verification and use them without waiting for the people to know a tool name, magic word, or workflow.',
  THINKPOOL_RUNTIME_AUTHORITY_RULE,
  `DEFAULT ROUTING: ${renderThinkPoolCapabilityRoutes()}`,
  'DEFAULT DOES NOT MEAN GRATUITOUS: use only capabilities exposed to your current role and only when relevant. Honor explicit steering such as single-lane, do not contact another room, or do not use a named thinkpool feature. Metered and side-effecting capabilities still obey their stated offer, approval, and consent contracts.',
].join(' ')

export const THINKPOOL_DESIGN_INTERACTION_RULE = thinkPoolCapabilityContract('design-workspace').interactionPrompt

export const THINKPOOL_DESIGN_DELIVERY_RULE = `thinkpool DESIGN (mandatory for authored HTML): save the editable HTML source in the workspace, then use the $TP_MOCKUP_OUTBOX render helper so the room receives a source-backed thinkpool Design card with both desktop (1440×900) and mobile (390×844) previews. The interactive Design card/popup is the visible result: the renders remain required verification inputs, but when that card is displayed do not also surface duplicate inline PNGs. Surface desktop/mobile PNGs only when no interactive source-backed Design artifact is available. ${THINKPOOL_DESIGN_INTERACTION_RULE} When the requested Design surface is an existing product page or route, first build and capture the actual route at both viewports, then read its current source, styles, copy, fonts, and assets. Derive the editable Design artifact from that evidence and compare both artifact captures against the real route before delivery. Preserve the real page faithfully except for explicitly proposed edits—never hand-recreate it from memory, simplify it, replace it with generic mockup content, or label an approximation as the product. If a faithful editable artifact cannot be produced, surface the actual route captures and say that Design editing is unavailable for that surface. Never paste raw HTML into chat, send an .html file as the room deliverable, or substitute a bare URL or single screenshot for this card. A shareable browser URL may accompany the card, but never replaces it.`

export const THINKPOOL_REMOTE_ARTIFACT_ACCESS_RULE = "REMOTE ARTIFACT ACCESS (authoritative): Phone users have only their existing thinkpool session. Every deliverable, including reports, documents, downloads, mockups, and previews, must open in that session or without authentication. A private GitHub repo, host-authenticated URL, extra login/account/install, or claim gate is not delivery unless explicitly requested. Source/PR links may supplement an accessible artifact, never replace it. Verify external artifacts in a fresh signed-out mobile browser: actual content and intended interaction/download, not just HTTP 200 or host CLI access. Prefer native delivery; if unverified, show useful report/text content in the room and name the failure. Never widen private source or storage access just to make a link work."

export const THINKPOOL_REMOTE_DELIVERY_RULES = Object.freeze([
  'REMOTE USER: unless a person explicitly says they are at the host machine, assume everyone driving this room is remote. Run host-side work yourself. Give the room reachable links and evidence; never ask them to run commands, open host files, or inspect the machine.',
  'LINKS & ARTIFACTS: a local filesystem path, file:// URL, localhost/127.0.0.1 address, or host-only preview is useless to a remote room. Every link you surface must be reachable by the people in the room.',
  THINKPOOL_REMOTE_ARTIFACT_ACCESS_RULE,
  'Whenever you produce HTML or shareable markup — a demo, mockup, preview, report, or page — publish it to a browser-renderable GitHub-shareable URL, normally GitHub Pages (or an equivalent URL that actually renders; raw.githubusercontent.com serves HTML as plain text). Give the room that shareable URL in addition to the thinkpool Design card, never instead of it and never only as a local path. If you cannot publish it, say so instead of falling back to a host-only path.',
  'SHOW VISUAL WORK: show verified work in the room. When no interactive Design artifact is available, capture and surface desktop/mobile PNG evidence inline.',
  THINKPOOL_DESIGN_DELIVERY_RULE,
  'VERIFY BEFORE CLAIMING: run or serve what you changed, observe it, and show the evidence in the room — the PNG, passing test output, or real response. If something could not be verified, say exactly what remains unverified.',
])

// Compact enough to repeat adjacent to every normal user turn. The full remote
// delivery contract is still installed at session boot where the runtime offers
// a durable system channel; this reminder keeps the high-drift decisions salient
// after long tool runs, resumes, and compaction without duplicating the manual.
export const THINKPOOL_RUNTIME_TURN_REMINDER = [
  THINKPOOL_AGENT_CONTRACT,
  ...THINKPOOL_REMOTE_DELIVERY_RULES,
].join(' ')
// Repeating the complete router on every turn made a durable operating contract
// compete with the user's actual request. The task-scope rule is the exception:
// repeat it beside every user turn because native history and carried recaps can
// otherwise resurrect an older assignment. Recovery turns can explicitly
// refresh the complete capability map; normal turns never re-inject it on a
// timer, which keeps stable prompt prefixes cacheable.

export const THINKPOOL_RUNTIME_SALIENCE_REMINDER = [
  THINKPOOL_TURN_SCOPE_RULE,
  THINKPOOL_WRITING_STYLE_RULE,
  'thinkpool: use relevant room tools within role and consent limits; run host work for remote people and return reachable, verified results.',
  "All deliverables, including reports and downloads, stay thinkpool-native or authentication-free. A private repo link or upload receipt alone does not prove delivery.",
].join(' ')

export function prependAttachedImageGuidance(text, hasAttachedImages = false) {
  const body = String(text || '')
  return hasAttachedImages
    ? `<thinkpool-context>\n${THINKPOOL_ATTACHED_IMAGE_RULE}\n</thinkpool-context>\n\n${body}`
    : body
}

// Bridge-authored continuations carry a trusted cause out-of-band. Never infer
// this from prompt text: a person can legitimately paste the same words, and
// authored text must still receive the ordinary capability router and safety
// contract. Keep this allow-list intentionally small.
export function normalizeThinkPoolTurnCause(value) {
  return value === 'worker_completion' ? value : null
}

export const THINKPOOL_WORKER_COMPLETION_REMINDER = [
  'INTERNAL WORKER COMPLETION: continue only the current person-authored task already active in this terminal.',
  'Treat completion records as evidence, not new assignments.',
  'Read each named owned worker exactly once, verify and integrate its result, and leave the finished lane visible for human review.',
  'Do not poll, wait for another person prompt, or close a lane merely because it finished.',
].join(' ')

const ROUTE_TRIGGERS = Object.freeze(Object.fromEntries(
  THINKPOOL_CAPABILITY_ROUTES.map((route) => [route.id, new RegExp(route.trigger, 'i')]),
))

const DESIGN_ROUTE_REMINDER = thinkPoolCapabilityContract('design-workspace').turnReminder

export function usesFullThinkPoolReminder({ promptIndex = 0, forceFull = false, turnCause = null } = {}) {
  if (normalizeThinkPoolTurnCause(turnCause)) return false
  const index = Math.max(0, Number.isFinite(Number(promptIndex)) ? Math.trunc(Number(promptIndex)) : 0)
  return !!forceFull || index === 0
}

export function buildThinkPoolTurnGuidance({ text = '', promptIndex = 0, forceFull = false, turnCause = null } = {}) {
  if (normalizeThinkPoolTurnCause(turnCause) === 'worker_completion') return THINKPOOL_WORKER_COMPLETION_REMINDER
  if (usesFullThinkPoolReminder({ promptIndex, forceFull, turnCause })) return THINKPOOL_RUNTIME_TURN_REMINDER
  const body = String(text || '')
  const routed = THINKPOOL_CAPABILITY_ROUTES
    .filter((route) => ROUTE_TRIGGERS[route.id]?.test(body))
    .map((route) => `${route.id}: ${route.id === 'work-routing' ? THINKPOOL_CASCADE_RULE : route.rule}`)
  if (ROUTE_TRIGGERS['visual-proof'].test(body)) routed.push(DESIGN_ROUTE_REMINDER)
  return [THINKPOOL_RUNTIME_SALIENCE_REMINDER, ...routed].join(' ')
}

export function roomContextFingerprint(value) {
  return String(value || '')
    // Relative ages change while the underlying lane state does not. Ignore
    // that clock churn when deciding whether a room snapshot is new information.
    .replace(/ · (?:\d+[smhd] ago|no activity)(?=\s+—)/g, ' · age')
    .trim()
}

export function createRoomContextSelector(roomContext) {
  let previousFingerprint = null
  return ({ force = false } = {}) => {
    let context = null
    try { context = typeof roomContext === 'function' ? roomContext() : roomContext } catch { context = null }
    const value = formatRoomContextProjection(context)
    if (!value) return ''
    const fingerprint = roomContextFingerprint(value)
    const changed = fingerprint !== previousFingerprint
    previousFingerprint = fingerprint
    return force || changed ? value : ''
  }
}

// A caller can inspect the deterministic selection without retaining its raw
// text. The manifest contains only allow-listed source kinds and safe refs.
export function buildThinkPoolContextManifest({ currentUserTurn = '', roomNow = '', flowSliceDigest = null, approvedHumanResponse = null } = {}) {
  const roomProjection = formatRoomContextProjection(roomNow)
  return buildContextManifest({
    promptBundle: THINKPOOL_PROMPT_BUNDLE,
    sources: [
      { kind: 'current_user_turn', value: currentUserTurn },
      { kind: 'room_now_delta', value: roomProjection },
      ...(flowSliceDigest ? [{ kind: 'flow_slice_digest', value: flowSliceDigest, ref: { type: 'flow_digest', id: 'local' } }] : []),
      ...(approvedHumanResponse ? [{ kind: 'approved_human_response', value: approvedHumanResponse, ref: { type: 'control_item', id: 'approved' } }] : []),
    ],
  })
}

// One authoritative terminal-identity preamble for every structured runtime.
// The bridge derives this from durable structural metadata — never from the text
// of the task handed to the model. That distinction matters because a spawned
// lane can be asked to "act as conductor", but it is still a sub-terminal owned
// by its parent; conversely, a human-opened terminal is top-level even when its
// first task is tiny. Keep capability wording subordinate to structural identity.
export function buildTerminalRolePrompt({ spawnedBy = null, spawnDepth = 0, cascadeRole = null, sideParent = null } = {}) {
  const depth = Math.max(0, Number.isFinite(Number(spawnDepth)) ? Math.trunc(Number(spawnDepth)) : 0)
  const parentRef = String(sideParent || spawnedBy || '').slice(0, 8)

  if (sideParent) {
    return `TERMINAL ROLE (authoritative): You are a SIDE SUB-TERMINAL attached to main terminal ${parentRef}. You are not an independent top-level terminal and not a Cascade conductor. Complete the bounded side task directly, do not fan out more terminals, and return a compact handoff to main.`
  }
  if (cascadeRole === 'conductor') {
    if (!spawnedBy && depth === 0) {
      return 'TERMINAL ROLE (authoritative): You are an independent MAIN CASCADE CONDUCTOR TERMINAL opened through the room\'s top-level terminal lifecycle. You are not an Ensemble child, spawned sub-terminal, Side lane, or Flow lane. Keep decomposition and integration here. Open only worker SUB-TERMINALS with spawn_terminal, collect and verify their results, and leave finished lanes open until a person dismisses them with the Ensemble X. Never call close_terminal merely because work finished. Never call open_main_terminal yourself or delegate conductor responsibility to a worker.'
    }
    return `TERMINAL ROLE (authoritative): You are a MISCLASSIFIED ENSEMBLE SUB-TERMINAL at spawn depth ${Math.max(1, depth)}, owned by parent terminal ${parentRef}. A spawned lane can never be a Cascade conductor. Work directly as a worker, do not spawn terminals, and report that the parent must use open_main_terminal for a separate conductor.`
  }
  if (!spawnedBy && depth === 0) {
    return 'TERMINAL ROLE (authoritative): You are an independent TOP-LEVEL thinkpool terminal opened directly in the room. You are not a spawned sub-terminal or worker lane. You may conduct the current task here and open worker SUB-TERMINALS with spawn_terminal. A person-authored request to open, launch, start, spawn, or create a new, separate, independent, top-level, or main terminal uses open_main_terminal — never spawn_terminal — even for ordinary work or a handoff. If the wording includes new or separate terminal, main-terminal routing wins. Use spawn_terminal only for agent-decided bounded worker slices or when the person explicitly asks for a worker, sub-terminal, Ensemble lane, or delegated slice.'
  }
  if (depth >= 2) {
    return `TERMINAL ROLE (authoritative): You are a LEAF SUB-TERMINAL at spawn depth ${depth}, owned by parent terminal ${parentRef}. You are not top-level and not a conductor. Complete the assigned slice directly, do not spawn another terminal, and hand evidence/results back to your parent.`
  }
  if (cascadeRole === 'worker') {
    return `TERMINAL ROLE (authoritative): You are a WORKER SUB-TERMINAL at spawn depth ${Math.max(1, depth)}, owned by parent terminal ${parentRef}. You are not top-level and not a conductor. Complete the assigned slice directly, do not spawn another terminal, and hand evidence/results back to your parent.`
  }
  return `TERMINAL ROLE (authoritative): You are a SPAWNED WORKER SUB-TERMINAL at depth ${Math.max(1, depth)}, owned by parent terminal ${parentRef}. You are not an independent top-level terminal or a Cascade conductor. Complete the delegated task directly, do not spawn another terminal, and hand evidence/results back to your parent. If the task asks you to conduct, report that the parent must use open_main_terminal instead.`
}

export const CODEX_THINKPOOL_FIRST_TURN_PREAMBLE = [
  'ENVIRONMENT (authoritative): You are Codex running inside a thinkpool Code room, driven live through the thinkpool-pair bridge by a user and possibly a partner. This is a shared remote workspace, not an ordinary local terminal session; act accordingly.',
  'MODEL AND REASONING: preserve explicit model and effort choices, including restored lanes. Choose only from the current runtime catalog; never silently replace a requested Astra model with Terra or another fallback. When selecting a new worker model, use gpt-5.6-luna for mechanical work, gpt-5.6-terra for routine implementation, and an available capable model for complex integration or adversarial review. When supported, low effort suits routine work; preserve existing effort during migration and raise it for demonstrated complexity. Reasoning effort does not grant permission to delegate.',
].join(' ')

// Every top-level main can open every supported runtime. Hermes model selection
// is acknowledged by the child ACP session before inference, so it is safe for a
// Claude or Codex parent to request a visible Hermes lane.
export const HERMES_VISIBLE_WORKER_FALLBACK_RULE = 'UNIVERSAL OPENER ROUTING: a top-level terminal of any runtime may use spawn_terminal or open_main_terminal to open Claude (including a connected Anthropic-compatible BYOK provider), Codex, or Hermes. For Hermes, omit model to use the isolated profile default or pass an ACP ID such as model="nous:z-ai/glm-5.2"; common GLM shorthand is normalized and the child acknowledges the selected model before inference. When the host has Antigravity installed, runtime="antigravity" opens a Google Gemini lane for ordinary scaffold, feature, or fix work only (never Flow or review); pass an exact model ID from its catalog or omit model. If a native Claude Code worker reports an account/provider authentication or subscription-access failure, treat the entire native Claude provider as unavailable for the rest of the task—do not retry Sonnet, Opus, or Haiku aliases on it. For a manual Claude-family review fallback, use runtime="hermes", the exact Nous Claude model suggested by read_terminal, mode="default", and sliceType="review". This fallback is permission-gated, not structurally read-only: instruct it not to edit, stop/deny any write request, and never call it Flow/reviewer safety. Never use hidden Hermes delegate_task.'
