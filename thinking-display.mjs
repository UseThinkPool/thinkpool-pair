// ── reasoning display (2026-09-26) ───────────────────────────────────────
// Opus 5 (and every Claude from 4.7 on) defaults thinking `display` to
// "omitted": the SDK still streams thinking blocks, but their text is EMPTY.
// In a Code room that reads as a dead turn — a long tool-only run shows a
// collapsed call group and nothing else. Measured on room Y1JWQYE3 lane
// 4d3bdb90: 57 assistant events, 20 thinking blocks, ALL 20 empty, and one
// single text block in the entire session. Ask for "summarized" so the room
// gets the reasoning Claude Code's own TUI shows. `display` is a visibility
// switch only — thinking happens and is billed identically either way.
//
// Gated, because `thinking: {type:'adaptive'}` is NOT universal: Haiku 4.5 and
// every pre-4.6 Claude still take budget_tokens and reject adaptive, and a
// custom Anthropic-compatible provider (z.ai GLM et al, reached via
// ANTHROPIC_BASE_URL) does not accept the parameter at all. An unknown or
// absent model keeps today's behaviour rather than risking a 400 on a lane we
// cannot name — being silent beats being broken.
const ADAPTIVE_THINKING_MODEL = /(?:^|[-/:])(?:opus-(?:4-[678]|5(?:-[56])?)|sonnet-(?:4-6|5(?:-[56])?)|haiku-5-5|fable-5(?:-[12])?|mythos-5(?:-1)?)(?![0-9])/i
const BARE_CURRENT_ALIAS = /^(?:opus|sonnet|haiku|fable|mythos)$/i
export function applyThinkingDisplay(opts, model) {
  if (wantsSummarizedThinking(model, opts?.env)) opts.thinking = { type: 'adaptive', display: 'summarized' }
  else delete opts.thinking
  return opts
}

export const wantsSummarizedThinking = (model, env = {}) => {
  if (env?.ANTHROPIC_BASE_URL) return false           // custom provider — not the Anthropic schema
  const s = String(model || '').trim().toLowerCase().replace(/\[[^\]]*\]/g, '')   // drop a [1m] marker
  // 'default' is the SDK's own "Default (recommended)" row, which resolves to the
  // current flagship (0.3.354: claude-opus-5-6, supportsAdaptiveThinking: true).
  // An ABSENT model is different: it defers to whatever the host configured, which
  // may be Haiku — keep today's behaviour there rather than risk a 400.
  if (!s) return false
  if (s === 'default') return true
  if (BARE_CURRENT_ALIAS.test(s)) return true         // bare alias resolves to the current generation
  return ADAPTIVE_THINKING_MODEL.test(s)
}
