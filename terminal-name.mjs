import { nativeClaudeProviderAccessFailed } from './cross-terminal.mjs'
import nlp from 'compromise/two'

const SKIP = new Set([
  'a', 'an', 'and', 'are', 'at', 'be', 'can', 'could', 'for', 'from', 'how', 'i',
  'in', 'is', 'it', 'just', 'like', 'maybe', 'me', 'my', 'of', 'on', 'or', 'our',
  'please', 'something', 'that', 'the', 'this', 'to', 'we', 'with', 'would', 'you',
  'do', 'much', 'better', 'really', 'need', 'want', 'your', 'their', 'its',
  'also', 'all', 'away', 'before', 'cause', 'does', 'dont', "don't", 'fully', 'has',
  'have', 'now', 'occasionally', 'return', 'second', 'so', 'sometimes', 'still',
  'than', 'then', 'there', 'what', 'when', 'where', 'which', 'who', 'whenever',
  'why', 'working',
])

const GENERIC = /^(?:new )?(?:agent |coding )?(?:terminal|task|lane|session|work)$/i
const INTENT_HEADING = /^(?:#{1,6}\s*)?(?:task|goal|objective|request|mission|assignment|problem(?: to solve)?|what to do)(?:\s*:\s*(.*)|\s*)$/i
const ANY_HEADING = /^(?:#{1,6}\s+|(?:context|background|constraints?|inputs?|outputs?|acceptance|success criteria|steps?|assumptions?|open questions?|notes?|references?|environment)\s*:)/i
const NOISE = /^(?:context|background|for reference|here(?:'s| is)|note|current(?:ly)?|example|environment|room now|constraints?|acceptance|success criteria)\b/i
const EXPLANATION = /^(?:because|cause|since|so that|this is because)\b/i
const CONSTRAINT = /^(?:users? can still|keep|must|never|should|without)\b/i
const DEPENDENT_FRAGMENT = /^(?:after|before|by|during|for|from|in|instead(?: of)?|on|through|until|with|without)\b/i
const ISSUE = /\b(?:broken|buggy|crash(?:es|ed|ing)?|duplicate|error|fail(?:s|ed|ing|ure)?|flash(?:es|ed|ing)?|missing|no animation|not working|out of (?:scrollable )?view|stuck|wrong)\b/i
const REQUEST = /^(?:please\s+)?(?:can|could|would|will)\s+(?:we|you)\b|^(?:please\s+)?(?:how about|let's|let us|we need to|i want you to)\b/i
const SECRET = /(?<![\p{L}\p{N}])(?:sk-(?:proj-)?[a-z0-9_-]{8,}|gsk_[a-z0-9_-]{8,}|xox[baprs]-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9_-]{8,}|glpat-[a-z0-9_-]{8,}|npm_[a-z0-9]{24,}|(?:sk|rk)_(?:live|test)_[a-z0-9]{8,}|whsec_[a-z0-9]{8,}|AIza[a-z0-9_-]{8,}|AKIA[A-Z0-9]{12,}|bearer\s+[a-z0-9._-]{8,}|eyJ[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,})(?![\p{L}\p{N}])/giu
const HANDOFF_MARKER = /^---\s*(?:the person's next message|current person request(?:\s*\([^\n]*\))?|side task)\s*---\s*$/gim
const CURRENT_REQUEST_MARKER = /^(?:#{1,6}\s*)?CURRENT PERSON REQUEST(?:\s*\([^\n]*\))?\s*:?\s*/gim
const QUESTION_WORDS = new Set(['how', 'what', 'when', 'where', 'which', 'who', 'whom', 'whose', 'why'])
const PREFERENCE_WORDS = new Set(['avoid', 'choose', 'include', 'need', 'use', 'want'])
const PREFERENCE_OBJECT_WORDS = new Set(['avoid', 'choose', 'include', 'use'])

const conceptsForTerm = (term) => new Set(
  [term?.text, term?.normal, term?.machine, term?.implicit]
    .map((value) => String(value || '').trim().toLowerCase())
    .filter(Boolean),
)

const analyzeGrammar = (value, suppliedTerms = null) => {
  const text = String(value || '').trim()
  const terms = suppliedTerms || nlp(text).json({ terms: true }).flatMap((sentence) => sentence.terms || [])
  const visible = terms
    .filter((term) => String(term?.text || '').trim())
    .map((term) => ({ text: term.text, concepts: conceptsForTerm(term), tags: new Set(term.tags || []) }))
  const hasQuestionWord = visible.some((term) => [...term.concepts].some((word) => QUESTION_WORDS.has(word)))
  const taggedQuestionWord = visible.some((term) => term.tags.has('QuestionWord'))
  const negative = terms.some((term) => Array.isArray(term?.tags) && term.tags.includes('Negative'))
  const preference = terms.some((term) => [...conceptsForTerm(term)].some((word) => PREFERENCE_WORDS.has(word)))
  return {
    text,
    visible,
    informationRequest: hasQuestionWord && (taggedQuestionWord || /\?\s*$/.test(text)),
    negativePreference: negative && preference,
  }
}

const parsedClauses = (value) => String(value || '')
  .replace(/,\s*(?:but|however)\s+/gi, '\n')
  .split(/\n+|;\s*/)
  .flatMap((part) => {
    const text = part.trim()
    if (!text) return []
    const sentences = nlp(text).json({ terms: true })
    return sentences.length
      ? sentences.map((sentence) => analyzeGrammar(sentence.text, sentence.terms || []))
      : [analyzeGrammar(text)]
  })
  .filter((clause) => clause.text)

const questionSubject = (analysis) => {
  const index = analysis.visible.findIndex((term) => [...term.concepts].some((word) => QUESTION_WORDS.has(word)))
  return index >= 0 ? analysis.visible.slice(index + 1).map((term) => term.text).join(' ') : analysis.text
}

const negativePreferenceSubject = (analysis) => {
  let index = -1
  for (let i = 0; i < analysis.visible.length; i++) {
    if ([...analysis.visible[i].concepts].some((word) => PREFERENCE_OBJECT_WORDS.has(word))) index = i
  }
  if (index < 0) {
    index = analysis.visible.findIndex((term) => [...term.concepts].some((word) => word === 'need' || word === 'want'))
  }
  return index >= 0 ? analysis.visible.slice(index + 1).map((term) => term.text).join(' ') : analysis.text
}

const ACTIONS = Object.freeze([
  { title: 'Fix', score: 100, re: /\b(?:fix|fixes|fixed|fixing|repair|repairs|repaired|repairing)\b/i },
  { title: 'Harden', score: 98, re: /\b(?:harden|hardens|hardened|hardening)\b/i },
  { title: 'Snap', score: 96, re: /\b(?:snap|snaps|snapped|snapping)\b/i },
  { title: 'Improve', score: 94, re: /\b(?:improve|improves|improved|improving|optimi[sz](?:e|es|ed|ing)|\bbetter\b)\b/i },
  { title: 'Rework', score: 93, re: /\b(?:rework|reworks|reworked|reworking)\b/i },
  { title: 'Implement', score: 92, re: /\b(?:implement|implements|implemented|implementing)\b/i },
  { title: 'Build', score: 90, re: /\b(?:build|builds|built|building|create|creates|created|creating)\b/i },
  { title: 'Add', score: 88, re: /\b(?:add|adds|added|adding|wire|wires|wired|wiring)\b/i },
  { title: 'Replace', score: 87, re: /\b(?:replace|replaces|replaced|replacing|migrate|migrates|migrated|migrating)\b/i },
  { title: 'Rename', score: 86, re: /\b(?:rename|renames|renamed|renaming)\b/i },
  { title: 'Name', score: 85, re: /\b(?:name|names|named|naming)\b/i },
  { title: 'Refactor', score: 84, re: /\b(?:refactor|refactors|refactored|refactoring|simplify|simplifies|simplified|simplifying)\b/i },
  { title: 'Remove', score: 83, re: /\b(?:remove|removes|removed|removing)\b/i },
  { title: 'Update', score: 82, re: /\b(?:update|updates|updated|updating|change|changes|changed|changing)\b/i },
  { title: 'Debug', score: 76, re: /\b(?:debug|debugs|debugged|debugging|diagnose|diagnoses|diagnosed|diagnosing|trace|traces|traced|tracing)\b/i },
  { title: 'Audit', score: 70, re: /\b(?:audit|audits|audited|auditing|check|checks|checked|checking|investigate|investigates|investigated|investigating|review|reviews|reviewed|reviewing|test|tests|tested|testing|verify|verifies|verified|verifying)\b/i },
])

const bestAction = (value) => {
  const text = String(value || '')
  let best = null
  for (const action of ACTIONS) {
    const match = text.match(action.re)
    if (!match) continue
    const candidate = { ...action, index: match.index, match: match[0] }
    if (!best || candidate.score > best.score || (candidate.score === best.score && candidate.index < best.index)) best = candidate
  }
  return best
}

const withoutSecrets = (value) => String(value || '').replace(SECRET, ' ')
const containsSecret = (value) => {
  SECRET.lastIndex = 0
  const found = SECRET.test(String(value || ''))
  SECRET.lastIndex = 0
  return found
}

const pathLabel = (path) => {
  const clean = path.replace(/[?#].*$/, '').replace(/[),.;:]+$/, '')
  const segments = clean.split(/[\\/]/).filter(Boolean)
  const leaf = segments.at(-1) || ''
  return leaf
    .replace(/\.(?:[cm]?[jt]sx?|tsx?|json|md|html?|css|scss|py|rb|rs|go|java|kt|swift|sh|ya?ml|toml)$/i, '')
    .replace(/[-_.]+/g, ' ')
}

const withoutHostReferences = (value) => String(value || '')
  .replace(/\bhttps?:\/\/[^\s<>"'`]+/gi, ' ')
  .replace(/(^|[\s("'`])((?:\.{0,2}\/)[^\s<>"'`]+)/g, (_all, lead, path) => `${lead}${pathLabel(path)}`)
  .replace(/\b[A-Za-z]:\\[^\s<>"'`]+/g, (path) => pathLabel(path))
  .replace(/\b(?:[\p{L}\p{N}_.-]+\/)+[\p{L}\p{N}_.-]+\.(?:[cm]?[jt]sx?|tsx?|json|md|html?|css|scss|py|rb|rs|go|java|kt|swift|sh|ya?ml|toml)\b/giu, (path) => pathLabel(path))

const stripPromptNoise = (value) => {
  let text = withoutSecrets(String(value || '').slice(0, 24000))
  // A carried recap or Side handoff puts the new request after one of these markers.
  // The suffix is the task; everything before it is context the lane still needs, but
  // the title does not.
  const markers = [...text.matchAll(HANDOFF_MARKER)]
  const marker = markers.at(-1)
  if (marker) text = text.slice(marker.index + marker[0].length)
  return text
    .replace(/<(?:thinkpool-context|system-reminder|environment_context|recommended_plugins)\b[^>]*>[\s\S]*?<\/(?:thinkpool-context|system-reminder|environment_context|recommended_plugins)>/gi, ' ')
    .replace(/^\s*\[[^\]\n]{1,300}\]\s*/g, '')
    .replace(/```[^\n]*\n[\s\S]*?(?:```|$)/g, ' ')
    .replace(/\r/g, '')
    .trim()
}

const explicitIntent = (text) => {
  const lines = text.split('\n')
  const intents = []
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].trim().match(INTENT_HEADING)
    if (!match) continue
    const picked = []
    if (match[1]?.trim()) picked.push(match[1].trim())
    for (let j = i + 1; j < lines.length && picked.join(' ').length < 1200; j++) {
      const line = lines[j].trim()
      if (ANY_HEADING.test(line) || INTENT_HEADING.test(line)) break
      if (line) picked.push(line.replace(/^[-*]\s*/, ''))
    }
    const intent = picked.join(' ').trim()
    if (intent) intents.push(intent)
  }
  // Long handoffs often include an old structured prompt before the current
  // objective. The final explicit intent is the closest one to the handoff.
  return intents.at(-1) || null
}

const bestIntentClause = (text) => {
  const clauses = parsedClauses(text)
  let best = null
  for (const parsed of clauses) {
    const clause = parsed.text.replace(/^[-*#>\d.)\s]+/, '').trim()
    if (!clause || /^(?:https?:\/\/|\/|[A-Za-z]:\\)/.test(clause)) continue
    const grammar = clause === parsed.text ? parsed : analyzeGrammar(clause)
    const action = bestAction(clause)
    let score = action?.score || 0
    if (REQUEST.test(clause)) score += 18
    if (grammar.informationRequest) score += 36
    if (ISSUE.test(clause)) score += /\b(?:crash|fail|flash|stuck|wrong)\w*\b/i.test(clause) ? 36 : 26
    if (grammar.visible.length >= 3 && grammar.visible.length <= 24) score += 10
    else if (grammar.visible.length > 40) score -= 14
    if (NOISE.test(clause)) score -= 30
    if (EXPLANATION.test(clause)) score -= 34
    if (CONSTRAINT.test(clause)) score -= 45
    if (grammar.negativePreference) score -= 70
    // A short dependent tail such as "From ground up" or "On mobile" adds
    // scope to the preceding request; it is not a standalone task. Recency is
    // deliberately not a signal here: the title should represent the main
    // theme, not whichever sentence happened to come last.
    if (!action && !REQUEST.test(clause) && !grammar.informationRequest && DEPENDENT_FRAGMENT.test(clause)) score -= 24
    if (!best || score > best.score) best = { clause, score }
  }
  return best?.clause || clauses[0]?.text || null
}

export function extractTerminalTask(value) {
  const text = stripPromptNoise(value)
  if (!text) return null
  return (explicitIntent(text) || bestIntentClause(text) || text).slice(0, 1600).trim() || null
}

function sanitizeGeneratedName(value) {
  const raw = String(value || '')
  if (containsSecret(raw)) return null
  const name = raw
    .trim()
    .split(/\r?\n/, 1)[0]
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/^\s*(?:[-*#>]+|title\s*:)\s*/i, '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/[^\p{L}\p{N}+#&.' -]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[.,;:!?]+$/u, '')
    .trim()
  if (!name || GENERIC.test(name) || nativeClaudeProviderAccessFailed(name)) return null
  if (/^(?:error|failed|sorry|unable|i (?:cannot|can't)|rate limit|request failed)\b/i.test(name)) return null
  return name
}

// Titles produced by the agent runtime itself (Claude ai-title, Hermes session
// title, Codex TUI-style title). They are already short task titles of a few
// words, so keep them whole up to the tab budget instead of the 2-3 word rule.
export function cleanNativeTerminalName(value) {
  const clean = sanitizeGeneratedName(value)
  if (!clean) return null
  // Runtime titlers sometimes answer the meta-request or title thinkpool's own
  // injected room scaffolding instead of the person's task (observed in Hermes).
  if (/^i(?:'m|\s+am|\s+understand|\s+can|\s+cannot|\s+can't|\s+will|\s+would|\s+should)\b/i.test(clean)) return null
  if (/\bsub-?terminal\b|\bterminal role\b|\brole initiali[sz]ation\b|\btitle for this conversation\b/i.test(clean)) return null
  let name = clean.split(/\s+/).filter(Boolean).slice(0, 8).join(' ')
  if (name.length > 48) name = name.slice(0, 48).replace(/\s+\S*$/, '').trim()
  return name || null
}

export function cleanTerminalName(value) {
  const raw = String(value || '')
  if (containsSecret(raw)) return null
  let name = raw
    .trim()
    .split(/\r?\n/, 1)[0]
    .replace(/^\s*(?:[-*#>]+|title\s*:?)\s*/i, '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/[^\p{L}\p{N}+#&.' -]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[.,;:!?]+$/u, '')
    .trim()
  if (!name || GENERIC.test(name) || nativeClaudeProviderAccessFailed(name)) return null
  if (/^(?:error|failed|sorry|unable|i (?:cannot|can't)|rate limit|request failed)\b/i.test(name)) return null
  if (name.length > 48) name = name.slice(0, 48).replace(/\s+\S*$/, '').trim()
  const words = name.split(/\s+/).filter(Boolean)
  const compactCjk = words.length === 1
    && /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(name)
  if ((words.length < 2 && !compactCjk) || words.length > 3) return null
  return name || null
}

const titleWord = (word) => {
  const lower = word.toLowerCase()
  if (lower === 'thinkpool' || lower === 'thinkpool.io') return 'thinkpool'
  if (lower === 'serverside') return 'Server-Side'
  if (/^(?:api|ci|css|db|html|llm|mcp|npm|sdk|ui|ux)$/i.test(word)) return lower.toUpperCase()
  if (/^[A-Z\d+#.-]{2,}$/.test(word) || /\d/.test(word)) return word
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
}

const contentWords = (value, excludedFamilies = []) => {
  const words = String(value || '').match(/[\p{L}\p{N}][\p{L}\p{N}+#.'-]*/gu) || []
  const seen = new Set()
  const result = []
  for (let word of words) {
    const lower = word.toLowerCase()
    if (SKIP.has(lower) || /^https?$/i.test(word)) continue
    // ACTIONS intentionally folds synonyms into one title verb (review/test/verify
    // all become Audit). Once that verb is chosen, words from the same family are
    // not objects. Keeping them spent the title budget on "Audit Reviews Audits"
    // before the extractor reached the actual scope.
    if (excludedFamilies.some((family) => family.test(word))) continue
    if (lower === 'flashes' || lower === 'flashing') word = 'flash'
    if (lower === 'failing' || lower === 'failed' || lower === 'fails') word = 'failure'
    const key = word.toLowerCase().replace(/(?:s|ed|ing)$/i, '')
    if (!key || seen.has(key)) continue
    seen.add(key)
    result.push(word)
  }
  return result
}

const taskTitle = (value) => {
  let body = String(value || '')
    .replace(/^\s*(?:hey|hi|okay|ok|so)\b[,:!]?\s*/i, '')
    .replace(/^\s*(?:return to (?:working on )?|can|could|would|will)\s+(?:we\s+|you\s+)?/i, '')
    .replace(/^\s*(?:how about|i (?:do not|don't) know|i guess|i want you to|we need to|your task is to|let(?:'s| us))\s+/i, '')
    .trim()
  if (!body) return null
  const grammar = analyzeGrammar(body)
  if (grammar.negativePreference) {
    const subject = contentWords(negativePreferenceSubject(grammar)).slice(0, 2)
    return subject.length ? cleanTerminalName(['Avoid', ...subject.map(titleWord)].join(' ')) : null
  }
  const informationRequest = grammar.informationRequest
  if (informationRequest) body = questionSubject(grammar).trim()
  const signalText = body
  body = body
    .replace(/\s*,?\s+(?:so (?:that|you|we|it)\b|because\b|cause\b|if you know what i mean\b)[\s\S]*$/i, '')
    .replace(/\s+for\s+(?:a|an|one|\d+)\s+(?:moment|second|minute|hour)s?\b[\s\S]*$/i, '')
    .trim()

  const issue = ISSUE.test(body)
  const action = bestAction(body)
  let verb = issue ? 'Fix' : action?.title
  if (!verb && /\bclos(?:e|es|ed|ing)\b/i.test(body)) verb = 'Close'
  if (!verb && /\bopen(?:s|ed|ing)?\b/i.test(body)) verb = 'Open'

  if (/\bautomatic(?:ally)?\b[\s\S]{0,24}\bnam(?:e|ing)\b/i.test(signalText) && /\bterminals?\b/i.test(signalText)) {
    if (/\bcontext\b[\s\S]{0,24}\broom\b|\broom\b[\s\S]{0,24}\bcontext\b/i.test(signalText)) return 'Contextual Terminal Names'
    verb = 'Auto-Name'
  }
  if (verb === 'Snap' && /\bterminal row\b/i.test(signalText) && /\bview\b/i.test(signalText)) return 'Snap Terminal Row'
  if (verb === 'Snap' && /\bclicked terminal\b/i.test(signalText) && /\bview\b/i.test(signalText)) return 'Snap Clicked Terminal'

  let domain = []
  let objectText = body
  if (action) {
    const before = body.slice(0, action.index)
    objectText = body.slice(action.index + action.match.length)
    const weakLead = bestAction(before)
    if (weakLead?.score <= 76) domain = contentWords(before.slice(weakLead.index + weakLead.match.length), [weakLead.re]).slice(0, 3)
    objectText = objectText.split(/\s*,?\s+(?:and|then)\s+(?:(?:also)\s+)?(?=(?:add|build|create|implement|remove|replace|update|wire)\b)/i, 1)[0]
    objectText = objectText.replace(/\b(?:and|then)\s+(?:audit|check|debug|investigate|review|test|verify)\b/gi, ' ')
  }
  const excludedObjectFamilies = action ? [action.re] : []
  let object = contentWords(objectText, excludedObjectFamilies)
  if (!object.length) object = contentWords(body, excludedObjectFamilies)
  if (informationRequest) {
    const available = object.findIndex((word) => /^available$/i.test(word))
    if (available > 0) object = [object[available], ...object.slice(0, available), ...object.slice(available + 1)]
  }
  const picked = [...domain, ...object]
    .filter((word, index, all) => all.findIndex((other) => other.toLowerCase() === word.toLowerCase()) === index)
    .slice(0, verb ? 2 : 3)
  if (!picked.length) return null
  return cleanTerminalName([verb, ...picked.map(titleWord)].filter(Boolean).join(' '))
}

export function fallbackTerminalName(text) {
  const body = withoutHostReferences(withoutSecrets(extractTerminalTask(text) || ''))
    .replace(/[`*_>#()[\]{}]/g, ' ')
    .slice(0, 1600)
  return taskTitle(body)
}

const MODEL_INPUT_MAX_BYTES = 1600

const truncateUtf8 = (value, maxBytes = MODEL_INPUT_MAX_BYTES) => {
  let result = ''
  let bytes = 0
  for (const char of String(value || '')) {
    const size = Buffer.byteLength(char, 'utf8')
    if (bytes + size > maxBytes) break
    result += char
    bytes += size
  }
  return result.trim()
}

const managedTaskText = (value) => {
  let text = stripPromptNoise(value)
  if (!text) return null
  const currentRequests = [...text.matchAll(CURRENT_REQUEST_MARKER)]
  const currentRequest = currentRequests.at(-1)
  if (currentRequest) text = text.slice(currentRequest.index + currentRequest[0].length)
  return (explicitIntent(text) || text).trim() || null
}

// The managed namer never receives room/system envelopes, secrets, URLs, or
// host paths. Preserve every clause of the current task so the model—not the
// brittle local title heuristic—chooses the primary outcome and constraints.
export function modelTerminalNameInput(text) {
  const body = withoutHostReferences(withoutSecrets(managedTaskText(text) || ''))
    .replace(/[`*_>#()[\]{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!body || containsSecret(body)) return null
  return truncateUtf8(body)
}
