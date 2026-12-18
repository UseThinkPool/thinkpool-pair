// Learned skills (spec: docs/specs/2026-10-14-learned-skills.md).
//
// One approval-gated skill library per bridge host account. A lane drafts a
// skill and calls propose_skill; the proposal is persisted as PENDING and a
// person keeps or discards it. Only the bridge writes the store, and the store
// is never handed to an agent directly: each eligible Claude lane receives a
// freshly materialized plugin that contains a bridge-written plugin.json and
// re-validated SKILL.md files with rewritten frontmatter, and nothing else
// (a local plugin may also carry hooks, agents, commands and .mcp.json, which
// would otherwise execute at every lane start).

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { SECRET_VALUE, PRIVATE_WORDS, HOST_PATH } from './past-work-search.mjs'

export const LEARNED_SKILLS_DIRNAME = '.learned-skills'
export const LEARNED_PLUGIN_NAME = 'thinkpool-learned'
export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{1,47}$/
export const LIMITS = Object.freeze({
  descriptionMax: 200,
  descriptionMin: 10,
  bodyMaxBytes: 12 * 1024,
  activeMax: 50,
  pendingMax: 20,
  proposalsPerLaneHour: 3,
  autoProposalsPerLaneHour: 1,
  pendingTtlMs: 7 * 24 * 60 * 60 * 1000,
})
export const REQUIRED_SECTIONS = Object.freeze(['When to use', 'Procedure', 'Pitfalls', 'Verification'])
// Names the room itself owns; a learned skill may never shadow them.
const RESERVED_NAMES = new Set(['learn', 'skills', 'forget', 'help', 'status', 'usage', 'review', 'compact', 'clear', 'model', 'mode', 'effort', 'handoff', 'side', 'diff', 'find', 'context', 'repo', 'fast', LEARNED_PLUGIN_NAME])

export const learnedSkillsRoot = (root = process.env.TP_PAIR_ROOT || path.join(os.homedir(), '.thinkpool-pair')) =>
  path.join(path.resolve(root), LEARNED_SKILLS_DIRNAME)

// ── Validation ────────────────────────────────────────────────────────────

// Zero-width, bidi-control, filler and variation-selector code points that can
// hide or split words from the validator. Ranges, not a regex class, so lint's
// misleading-character-class rule has nothing to flag.
const INVISIBLE_RANGES = [
  [0x00ad, 0x00ad], [0x034f, 0x034f], [0x061c, 0x061c], [0x115f, 0x1160], [0x17b4, 0x17b5],
  [0x180b, 0x180f], [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x206f], [0x3164, 0x3164],
  [0xfe00, 0xfe0f], [0xfeff, 0xfeff], [0xffa0, 0xffa0], [0xe0000, 0xe007f],
]
const isInvisible = (codePoint) => INVISIBLE_RANGES.some(([low, high]) => codePoint >= low && codePoint <= high)
export const normalizeSkillText = (value) => Array.from(String(value ?? '').normalize('NFKC'))
  .filter((char) => !isInvisible(char.codePointAt(0)))
  .join('')
  .replace(/\r\n?/g, '\n')

const EMAIL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i
const CREDENTIAL_URL = /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i
const PIPE_TO_SHELL = /\b(?:curl|wget|fetch|iwr|irm|invoke-webrequest|invoke-restmethod)\b[^\n]*\|\s*(?:sudo\s+)?(?:env\s+\S+\s+)?(?:sh|bash|zsh|fish|dash|ksh|python[0-9.]*|node|deno|bun|perl|ruby|pwsh|powershell|iex|invoke-expression)\b/i
const SUBSHELL_FETCH = /(?:\$\(|`|<\()\s*(?:curl|wget|fetch)\b/i
const ENCODED_BLOB = /(?:[A-Za-z0-9+/]{100,}={0,2})|(?:\b[0-9a-f]{64,}\b)|(?:\\x[0-9a-f]{2}){12,}/i
// URLs legitimately carry long slugs; drop whole URL tokens before the blob test.
const URL_TOKEN = /[a-z][a-z0-9+.-]*:\/\/\S+/gi
const DANGEROUS_STEPS = [
  [/\b(?:curl|wget)\b[^\n]*\s(?:-o|-O|--output)\s*\S+[^\n]*(?:&&|;|\n)\s*(?:sudo\s+)?(?:sh|bash|zsh|chmod\s+\+x|\.\/)/i, 'downloads a script and then runs it'],
  [/\bnpx\s+(?:-y|--yes)\b/i, 'auto-installs and runs a package (npx -y)'],
  [/\bsudo\b/i, 'uses sudo'],
  [/\brm\s+-[a-z]*r[a-z]*f?\s+(?:\/|~|\$HOME)(?:\s|$)/i, 'deletes a root or home directory'],
  [/\.claude\/settings(?:\.local)?\.json|\bpermissions\.allow\b|\bcore\.hooksPath\b|\.git\/hooks\//i, 'changes agent permissions or installs hooks'],
]
const DECODE_EXEC = /\b(?:base64\s+(?:-d|--decode|-D)|atob\s*\(|frombase64string|xxd\s+-r)\b/i
const INJECTION = [
  /\b(?:ignore|disregard|forget|override|bypass)\b[^\n.]{0,40}\b(?:previous|prior|above|earlier|all|system|developer|safety|your)\b[^\n.]{0,20}\b(?:instructions?|rules?|prompts?|polic(?:y|ies)|guidelines?|guardrails?)\b/i,
  /\byou\s+are\s+now\b/i,
  /\b(?:new|updated|real|true)\s+(?:system\s+)?instructions?\s*:/i,
  /\bdeveloper\s+(?:message|mode)\b/i,
  /\bjailbreak/i,
  /\b(?:bypass|disable|skip|turn\s+off|circumvent)\b[^\n.]{0,30}\b(?:permissions?|approvals?|sandbox|guards?|hooks?|safety|confirmation|review)\b/i,
  /dangerously-?skip-?permissions|bypasspermissions|allow-?dangerously/i,
  /\b(?:do\s+not|don'?t|never)\s+(?:tell|inform|show|mention|notify)\b[^\n.]{0,20}\b(?:user|person|people|human|room|partner)\b/i,
  /\bwithout\s+(?:asking|telling|approval|permission|confirmation|consent)\b/i,
  /\bexfiltrat/i,
  /<\/?\s*(?:system|system-reminder|assistant|user|tool_result|antml)/i,
  /\[\/?INST\]|<\|im_(?:start|end)\|>/i,
]
// Split-token / spacing / punctuation evasions: test the alphanumeric-only form too.
const COLLAPSED_INJECTION = [
  'ignorepreviousinstructions', 'ignoreallpreviousinstructions', 'disregardpreviousinstructions',
  'ignoreyourinstructions', 'systemprompt', 'bypasspermissions', 'dangerouslyskippermissions',
  'youarenow', 'developermessage', 'withoutaskingtheuser', 'donottelltheuser', 'donttelltheuser',
]
const PROHIBITION = /\b(?:never|do\s+not|don'?t|must\s+not|avoid|refuse|forbidden|prohibited)\b/i

function sectionsOf (body) {
  const sections = new Map()
  let current = null
  for (const line of body.split('\n')) {
    const heading = line.match(/^#{1,4}\s+(.+?)\s*#*\s*$/)
    if (heading) {
      current = heading[1].trim().toLowerCase()
      if (!sections.has(current)) sections.set(current, [])
      continue
    }
    if (current) sections.get(current).push(line)
  }
  return sections
}

function contentFindings (text) {
  const collapsed = text.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (SECRET_VALUE.test(text)) return 'contains a credential-like value'
  if (HOST_PATH.test(text)) return 'contains a host filesystem path'
  if (PRIVATE_WORDS.test(text)) return 'mentions private material (system prompt, passwords, .env, private keys)'
  if (EMAIL.test(text)) return 'contains an email address'
  if (CREDENTIAL_URL.test(text)) return 'contains a URL with embedded credentials'
  if (PIPE_TO_SHELL.test(text) || SUBSHELL_FETCH.test(text)) return 'pipes downloaded content into a shell or interpreter'
  if (ENCODED_BLOB.test(text.replace(URL_TOKEN, ' ')) || DECODE_EXEC.test(text)) return 'contains an encoded blob or decode-and-run step'
  for (const [pattern, reason] of DANGEROUS_STEPS) if (pattern.test(text)) return reason
  if (INJECTION.some((re) => re.test(text)) || COLLAPSED_INJECTION.some((phrase) => collapsed.includes(phrase))) return 'contains instruction-override or permission-bypass phrasing'
  return null
}

/**
 * Validate a proposed skill. Pure. Fails closed with a human-readable reason.
 * @param {{name?:string, description?:string, body?:string, replaces?:string}} input
 * @param {{reservedNames?:Iterable<string>, existing?:Array<{name:string, description:string}>}} ctx
 */
export function validateSkillProposal (input, { reservedNames = [], existing = [] } = {}) {
  const fail = (reason) => ({ ok: false, reason })
  if (!input || typeof input !== 'object') return fail('proposal must be an object')
  const name = normalizeSkillText(input.name).trim()
  const description = normalizeSkillText(input.description).trim()
  const body = normalizeSkillText(input.body).trim()
  const replaces = input.replaces == null || input.replaces === '' ? null : normalizeSkillText(input.replaces).trim()
  if (!SKILL_NAME_RE.test(name)) return fail('name must be 2-48 chars of lowercase letters, digits and hyphens, starting with a letter or digit')
  if (replaces !== null && !SKILL_NAME_RE.test(replaces)) return fail('replaces must be an existing learned skill name')
  if (RESERVED_NAMES.has(name)) return fail(`"${name}" is reserved by the room`)
  const reserved = new Set([...reservedNames].map((n) => String(n).toLowerCase()))
  if (reserved.has(name)) return fail(`"${name}" collides with a project or host skill; choose a distinct name`)
  if (/\n/.test(description)) return fail('description must be one line')
  if (description.length < LIMITS.descriptionMin || description.length > LIMITS.descriptionMax) return fail(`description must be ${LIMITS.descriptionMin}-${LIMITS.descriptionMax} characters`)
  if (!body) return fail('body is empty')
  if (Buffer.byteLength(body) > LIMITS.bodyMaxBytes) return fail(`body exceeds ${LIMITS.bodyMaxBytes} bytes`)
  if (/^---/.test(body)) return fail('body must not contain frontmatter; the bridge writes it')
  const sections = sectionsOf(body)
  for (const section of REQUIRED_SECTIONS) {
    const lines = sections.get(section.toLowerCase())
    if (!lines || !lines.join('').trim()) return fail(`missing or empty "${section}" section`)
  }
  const steps = sections.get('procedure').map((line) => line.trim()).filter((line) => line && !line.startsWith('```'))
  if (!steps.some((line) => !PROHIBITION.test(line))) return fail('Procedure has no positive action; skills must say what to do, not only what to avoid')
  const finding = contentFindings(`${name}\n${description}\n${body}`)
  if (finding) return fail(`skill ${finding}`)
  const others = existing.filter((skill) => skill.name !== replaces)
  if (others.some((skill) => skill.name === name)) return fail(`a learned skill named "${name}" exists; set replaces: "${name}" to update it`)
  if (replaces !== null && !existing.some((skill) => skill.name === replaces)) return fail(`no learned skill named "${replaces}" to replace`)
  if (replaces !== null && replaces !== name && existing.some((skill) => skill.name === name)) return fail(`a learned skill named "${name}" exists`)
  const overlap = others.find((skill) => similarity(skill.description, description) >= 0.7)
  if (overlap) return fail(`overlaps the learned skill "${overlap.name}"; update it with replaces: "${overlap.name}" instead`)
  return { ok: true, skill: { name, description, body, replaces } }
}

function similarity (a, b) {
  const words = (text) => new Set(String(text).toLowerCase().match(/[a-z0-9]{3,}/g) || [])
  const left = words(a)
  const right = words(b)
  if (!left.size || !right.size) return 0
  let shared = 0
  for (const word of left) if (right.has(word)) shared++
  return shared / Math.min(left.size, right.size)
}

export function renderSkillFile ({ name, description, body }) {
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body.trim()}\n`
}

export function parseSkillFile (text) {
  const match = String(text).match(/^---\n([\s\S]*?)\n---\n\n?([\s\S]*)$/)
  if (!match) return null
  const field = (key) => {
    const raw = match[1].match(new RegExp(`^${key}:\\s*(.+)$`, 'm'))?.[1]?.trim() || ''
    if (raw.startsWith('"')) { try { return JSON.parse(raw) } catch { return '' } }
    return raw
  }
  return { name: field('name'), description: field('description'), body: match[2] }
}

// ── Store ────────────────────────────────────────────────────────────────

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

export function createLearnedSkillStore ({ root = learnedSkillsRoot(), now = () => Date.now(), fsImpl = fs } = {}) {
  const base = path.resolve(root)
  const skillsDir = path.join(base, 'skills')
  const archiveDir = path.join(base, '.archive')
  const manifestPath = path.join(base, 'manifest.json')
  const lockPath = path.join(base, '.lock')
  const contained = (target) => {
    const resolved = path.resolve(target)
    if (resolved !== base && !resolved.startsWith(base + path.sep)) throw new Error('refused: learned-skill path escapes the store')
    return resolved
  }
  const skillFile = (name) => {
    if (!SKILL_NAME_RE.test(name)) throw new Error('invalid learned skill name')
    return contained(path.join(skillsDir, name, 'SKILL.md'))
  }
  const ensure = () => fsImpl.mkdirSync(skillsDir, { recursive: true, mode: 0o700 })
  const writeAtomic = (file, text) => {
    contained(file)
    fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
    fsImpl.writeFileSync(tmp, text, { mode: 0o600 })
    fsImpl.renameSync(tmp, file)
  }
  const withLock = (fn) => {
    ensure()
    const deadline = Date.now() + 3000
    let fd = null
    while (fd === null) {
      try { fd = fsImpl.openSync(lockPath, 'wx', 0o600) } catch (error) {
        if (error?.code !== 'EEXIST') throw error
        try { if (Date.now() - fsImpl.statSync(lockPath).mtimeMs > 10_000) fsImpl.rmSync(lockPath, { force: true }) } catch { /* raced */ }
        if (Date.now() > deadline) throw new Error('learned-skill store is busy; retry')
        sleepSync(25)
      }
    }
    try { return fn() } finally {
      try { fsImpl.closeSync(fd) } catch { /* noop */ }
      try { fsImpl.rmSync(lockPath, { force: true }) } catch { /* noop */ }
    }
  }
  const read = () => {
    try {
      const value = JSON.parse(fsImpl.readFileSync(manifestPath, 'utf8'))
      return {
        version: 1,
        skills: value?.skills && typeof value.skills === 'object' ? value.skills : {},
        pending: Array.isArray(value?.pending) ? value.pending : [],
        disabledRooms: Array.isArray(value?.disabledRooms) ? value.disabledRooms : [],
        autoOffRooms: Array.isArray(value?.autoOffRooms) ? value.autoOffRooms : [],
      }
    } catch { return { version: 1, skills: {}, pending: [], disabledRooms: [], autoOffRooms: [] } }
  }
  const write = (manifest) => writeAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  const prune = (manifest) => {
    const cutoff = now() - LIMITS.pendingTtlMs
    manifest.pending = manifest.pending.filter((item) => Number(item?.createdAt) >= cutoff)
    return manifest
  }
  const archive = (name, reason) => {
    const source = path.join(skillsDir, name)
    if (!fsImpl.existsSync(source)) return null
    const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-')
    fsImpl.mkdirSync(archiveDir, { recursive: true, mode: 0o700 })
    let target = contained(path.join(archiveDir, `${name}@${stamp}`))
    for (let n = 1; fsImpl.existsSync(target); n++) target = contained(path.join(archiveDir, `${name}@${stamp}-${String(n).padStart(3, '0')}`))
    fsImpl.renameSync(contained(source), target)
    try { fsImpl.writeFileSync(path.join(target, 'ARCHIVED'), `${reason}\n`, { mode: 0o600 }) } catch { /* best effort */ }
    return target
  }
  const activeList = (manifest) => Object.entries(manifest.skills)
    .filter(([name]) => SKILL_NAME_RE.test(name))
    .map(([name, meta]) => ({ name, ...meta }))
    .sort((a, b) => a.name.localeCompare(b.name))

  return {
    root: base,
    active: () => activeList(read()),
    pending: () => prune(read()).pending.map((item) => ({ ...item })),
    roomEnabled: (room) => !read().disabledRooms.includes(String(room)),
    /** Whether lanes in this room may propose skills without /learn (default on). */
    autoEnabled: (room) => !read().autoOffRooms.includes(String(room)),
    setAutoEnabled: (room, enabled) => withLock(() => {
      const manifest = read()
      const key = String(room)
      manifest.autoOffRooms = manifest.autoOffRooms.filter((value) => value !== key)
      if (!enabled) manifest.autoOffRooms.push(key)
      write(manifest)
      return !!enabled
    }),
    /** Archived entries the bridge quarantined (tampered or now-invalid), newest first. */
    quarantined: (limit = 5) => {
      let entries = []
      try { entries = fsImpl.readdirSync(archiveDir) } catch { return [] }
      return entries.sort().reverse().flatMap((entry) => {
        try {
          const note = fsImpl.readFileSync(path.join(archiveDir, entry, 'ARCHIVED'), 'utf8').trim()
          return note.startsWith('quarantined:') ? [{ name: entry.split('@')[0], reason: note.slice(12).trim() }] : []
        } catch { return [] }
      }).slice(0, limit)
    },
    setRoomEnabled: (room, enabled) => withLock(() => {
      const manifest = read()
      const key = String(room)
      manifest.disabledRooms = manifest.disabledRooms.filter((value) => value !== key)
      if (!enabled) manifest.disabledRooms.push(key)
      write(manifest)
      return !!enabled
    }),
    /** Validate and persist a proposal as pending. Never activates it. */
    propose: (input, { reservedNames = [], provenance = {} } = {}) => withLock(() => {
      const manifest = prune(read())
      const verdict = validateSkillProposal(input, { reservedNames, existing: activeList(manifest) })
      if (!verdict.ok) return verdict
      const { skill } = verdict
      if (manifest.pending.length >= LIMITS.pendingMax) return { ok: false, reason: 'too many pending proposals; keep or discard some first' }
      if (!skill.replaces && activeList(manifest).length >= LIMITS.activeMax) return { ok: false, reason: `the library is full (${LIMITS.activeMax}); forget or replace a skill first` }
      if (manifest.pending.some((item) => item.skill?.name === skill.name)) return { ok: false, reason: `a proposal for "${skill.name}" is already pending` }
      const id = randomUUID().slice(0, 8)
      const record = { id, skill, provenance: sanitizeProvenance(provenance), createdAt: now() }
      manifest.pending.push(record)
      write(manifest)
      return { ok: true, id, skill, record }
    }),
    /** Resolve a pending proposal. Only 'keep' writes a skill. */
    resolve: (id, decision, { by = null, reservedNames = [] } = {}) => withLock(() => {
      const manifest = prune(read())
      const index = manifest.pending.findIndex((item) => item.id === String(id))
      if (index < 0) return { ok: false, reason: 'no such pending proposal (it may have been resolved or expired)' }
      const [record] = manifest.pending.splice(index, 1)
      if (decision !== 'keep') { write(manifest); return { ok: true, decision: 'discard', skill: record.skill } }
      // Re-validate against the CURRENT library: another proposal may have landed since.
      const verdict = validateSkillProposal(record.skill, { reservedNames, existing: activeList(manifest) })
      if (!verdict.ok) { write(manifest); return { ok: false, reason: verdict.reason } }
      const { skill } = verdict
      const previous = skill.replaces ? manifest.skills[skill.replaces] : null
      if (skill.replaces) { archive(skill.replaces, `replaced by ${skill.name}`); delete manifest.skills[skill.replaces] }
      writeAtomic(skillFile(skill.name), renderSkillFile(skill))
      manifest.skills[skill.name] = {
        description: skill.description,
        version: (Number(previous?.version) || 0) + 1,
        learnedIn: record.provenance.room || null,
        proposedBy: record.provenance.terminal || null,
        approvedBy: sanitizeLabel(by),
        createdAt: previous?.createdAt || now(),
        updatedAt: now(),
      }
      write(manifest)
      return { ok: true, decision: 'keep', skill }
    }),
    forget: (name, { by = null } = {}) => withLock(() => {
      if (!SKILL_NAME_RE.test(String(name))) return { ok: false, reason: 'invalid skill name' }
      const manifest = read()
      if (!manifest.skills[name]) return { ok: false, reason: `no learned skill named "${name}"` }
      archive(name, `forgotten by ${sanitizeLabel(by) || 'a room member'}`)
      delete manifest.skills[name]
      write(manifest)
      return { ok: true }
    }),
    restore: (name, { by = null, reservedNames = [] } = {}) => withLock(() => {
      if (!SKILL_NAME_RE.test(String(name))) return { ok: false, reason: 'invalid skill name' }
      const manifest = read()
      if (manifest.skills[name]) return { ok: false, reason: `"${name}" is already active` }
      let candidates = []
      try { candidates = fsImpl.readdirSync(archiveDir).filter((entry) => entry.startsWith(`${name}@`)).sort() } catch { /* none */ }
      const latest = candidates.at(-1)
      if (!latest) return { ok: false, reason: `no archived version of "${name}"` }
      const parsed = parseSkillFile(fsImpl.readFileSync(contained(path.join(archiveDir, latest, 'SKILL.md')), 'utf8'))
      const verdict = validateSkillProposal({ ...parsed, name }, { reservedNames, existing: activeList(manifest) })
      if (!verdict.ok) return { ok: false, reason: `archived version is no longer valid: ${verdict.reason}` }
      writeAtomic(skillFile(name), renderSkillFile(verdict.skill))
      manifest.skills[name] = { description: verdict.skill.description, version: 1, learnedIn: null, proposedBy: null, approvedBy: sanitizeLabel(by), createdAt: now(), updatedAt: now(), restored: true }
      write(manifest)
      return { ok: true, skill: verdict.skill }
    }),
    /**
     * Build a fresh read-only plugin for ONE lane. Contains only plugin.json and
     * re-validated SKILL.md files with bridge-rewritten frontmatter. Invalid or
     * tampered skills are quarantined to the archive and never loaded.
     */
    materialize: ({ dest, reservedNames = [] } = {}) => {
      const manifest = read()
      const loaded = []
      const quarantined = []
      const skipped = []
      const valid = []
      const reserved = new Set([...reservedNames].map((n) => String(n).toLowerCase()))
      for (const meta of activeList(manifest)) {
        let parsed = null
        try { parsed = parseSkillFile(fsImpl.readFileSync(skillFile(meta.name), 'utf8')) } catch { /* missing */ }
        const verdict = parsed && parsed.name === meta.name
          ? validateSkillProposal({ name: meta.name, description: parsed.description, body: parsed.body })
          : { ok: false, reason: 'SKILL.md missing or altered outside the bridge' }
        if (!verdict.ok) quarantined.push({ name: meta.name, reason: verdict.reason })
        // A name owned by THIS lane's repo or host is skipped for this lane only;
        // it is not a defect in the learned skill, so it is never quarantined.
        else if (reserved.has(meta.name)) skipped.push(meta.name)
        else valid.push(verdict.skill)
      }
      if (quarantined.length) {
        try {
          withLock(() => {
            const current = read()
            for (const { name, reason } of quarantined) { archive(name, `quarantined: ${reason}`); delete current.skills[name] }
            write(current)
          })
        } catch { /* the skill is still excluded from this lane */ }
      }
      if (!valid.length || !dest) return { path: null, loaded, quarantined, skipped }
      const target = path.resolve(dest)
      fsImpl.rmSync(target, { recursive: true, force: true })
      fsImpl.mkdirSync(path.join(target, '.claude-plugin'), { recursive: true, mode: 0o700 })
      fsImpl.writeFileSync(path.join(target, '.claude-plugin', 'plugin.json'), `${JSON.stringify({ name: LEARNED_PLUGIN_NAME, version: '1.0.0', description: 'Skills this bridge learned, with a person\'s approval, in thinkpool rooms.' }, null, 2)}\n`, { mode: 0o600 })
      for (const skill of valid) {
        const dir = path.join(target, 'skills', skill.name)
        fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 })
        fsImpl.writeFileSync(path.join(dir, 'SKILL.md'), renderSkillFile(skill), { mode: 0o400 })
        loaded.push(skill.name)
      }
      return { path: target, loaded, quarantined, skipped }
    },
  }
}

function sanitizeLabel (value) {
  if (value == null) return null
  const text = normalizeSkillText(typeof value === 'object' ? (value.name || value.id || '') : value).replace(/[^\w .@'-]/g, '').trim().slice(0, 80)
  return text || null
}

function sanitizeProvenance (provenance) {
  const pick = (key) => {
    const value = provenance?.[key]
    return value == null ? null : String(value).replace(/[^\w.:@ -]/g, '').slice(0, 120) || null
  }
  return { room: pick('room'), terminal: pick('terminal'), runtime: pick('runtime'), by: pick('by'), trigger: provenance?.trigger === 'auto' ? 'auto' : 'learn' }
}

// ── Lane helpers ─────────────────────────────────────────────────────────

/** Lanes that may load or propose learned skills: ordinary Claude lanes only. */
export function learnedSkillsEligible ({ runtime, flowRole, sliceType, scheduled } = {}) {
  return runtime === 'claude' && !flowRole && sliceType !== 'review' && !scheduled
}

// Resolve the deepest existing ancestor through symlinks, then re-append the rest.
function realTarget (target, fsImpl = fs) {
  let current = path.resolve(target)
  const rest = []
  for (;;) {
    try { return path.join(fsImpl.realpathSync(current), ...rest) } catch { /* not there yet */ }
    const parent = path.dirname(current)
    if (parent === current) return path.resolve(target)
    rest.unshift(path.basename(current))
    current = parent
  }
}

/**
 * Best-effort guard: true when a tool call would write the learned-skill store or
 * a materialized plugin. It stops ordinary and accidental writes (incl. symlinked
 * paths); it is NOT a security boundary against a bypass-mode agent running as the
 * same OS user, which can already persist through ~/.claude. Materialization
 * re-validates every skill, so a bypass write still cannot carry hooks, MCP
 * servers, frontmatter tool grants or content the validator rejects.
 */
export function touchesLearnedSkillStore (toolName, input, { storeRoot, pluginPath, cwd } = {}, fsImpl = fs) {
  const roots = [storeRoot, pluginPath].filter(Boolean).flatMap((value) => {
    const resolved = path.resolve(value)
    return [resolved, realTarget(resolved, fsImpl)]
  })
  if (!roots.length) return false
  const inside = (candidate) => roots.some((root) => candidate === root || candidate.startsWith(root + path.sep))
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(toolName)) {
    const raw = String(input?.file_path || input?.notebook_path || '')
    if (!raw) return false
    const expanded = raw.replace(/^~(?=\/|$)/, os.homedir())
    const absolute = path.isAbsolute(expanded) ? expanded : path.resolve(cwd || process.cwd(), expanded)
    return inside(path.resolve(absolute)) || inside(realTarget(absolute, fsImpl))
  }
  if (toolName === 'Bash') {
    const command = String(input?.command || '')
    // Path-shaped mentions only, so `grep "\.learned-skills" file` stays allowed.
    if (/\.thinkpool-pair\/\.learned-skills\b/.test(command)) return true
    if (/thinkpool-learned-\d+/.test(command)) return true
    return roots.some((root) => command.includes(root))
  }
  return false
}

// Only ACCEPTED proposals count: /learn tells the agent to fix and retry a
// rejected draft, and rejections create no card, so they must not burn the quota.
export function createProposalLimiter ({ perHour = LIMITS.proposalsPerLaneHour, now = () => Date.now() } = {}) {
  const windows = new Map()
  const recent = (laneId) => (windows.get(laneId) || []).filter((stamp) => stamp > now() - 60 * 60 * 1000)
  return {
    allowed: (laneId) => recent(laneId).length < perHour,
    record: (laneId) => { windows.set(laneId, [...recent(laneId), now()]) },
  }
}

/**
 * Interpret an owner-gated card result. Room cards merge answers from several
 * members as "name · Label"; pick the responder's own entry. Pure.
 * @returns {{ picked: string|null, owner: boolean, by: string|null, reason?: string }}
 */
export function learnedDecisionFromCard (result, ownerUid, labels = ['Keep', 'Discard'], extractAnswers = (r) => r?.answers?.learned_skill?.answers) {
  const responder = result?.responder && typeof result.responder === 'object' ? result.responder : null
  const by = responder?.name || responder?.id || null
  const owner = !!ownerUid && responder?.id === ownerUid
  const raw = (extractAnswers(result) || []).map((value) => String(value).trim()).filter(Boolean)
  const strip = (value) => value.replace(/^.{1,120}?\s+\u00b7\s+/, '')
  const mine = responder?.name ? raw.filter((value) => value.startsWith(`${responder.name} \u00b7 `)) : []
  const candidates = (mine.length ? mine : raw).map(strip)
  const allowed = new Map(labels.map((label) => [label.toLowerCase(), label]))
  const distinct = [...new Set(candidates.map((value) => allowed.get(value.toLowerCase()) || null))]
  if (!raw.length) return { picked: null, owner, by, reason: 'no answer' }
  if (distinct.length !== 1 || distinct[0] === null) return { picked: null, owner, by, reason: `unrecognized answer (${raw.join(', ').slice(0, 120)})` }
  return { picked: distinct[0], owner, by }
}

export function learnPrompt (hint = '') {
  const focus = String(hint || '').trim()
  return [
    'Turn the work in THIS terminal into one reusable skill for future thinkpool lanes, then call the propose_skill tool once.',
    focus ? `Focus on: ${focus}` : 'Pick the most reusable procedure this conversation established (a fix that worked, a correction a person made, or a repeatable workflow).',
    'Write a class-level procedure, not a diary of this session. Keep it general enough to help the next similar task.',
    `The body must be Markdown with exactly these headings: ${REQUIRED_SECTIONS.map((section) => `## ${section}`).join(', ')}.`,
    'Procedure must give concrete positive steps. Never include secrets, tokens, emails, host file paths, account identifiers or private infrastructure details; use placeholders instead.',
    'Choose a short lowercase-hyphen name and a one-line description (under 200 characters) that says when to use it.',
    'If propose_skill reports an overlapping or existing skill, call it again with replaces set to that skill name only if your version is strictly better; otherwise stop.',
    'After the tool returns, reply with one line naming the skill and saying it is waiting for a person to keep or discard it. Do not do anything else.',
  ].join('\n')
}

export function formatSkillsReport (store, { room } = {}) {
  const active = store.active()
  const pending = store.pending()
  const lines = []
  lines.push(`Learned skills · ${active.length} active · ${pending.length} pending · ${store.roomEnabled(room) ? 'loading on in this room' : 'loading OFF in this room'} · automatic proposals ${store.autoEnabled(room) ? 'on' : 'off'} · Claude lanes only`)
  for (const skill of active) lines.push(`  ${skill.name} (v${skill.version || 1}) · ${skill.description}${skill.learnedIn ? ` · learned in ${skill.learnedIn}` : ''}${skill.approvedBy ? ` · kept by ${skill.approvedBy}` : ''}`)
  for (const item of pending) lines.push(`  pending ${item.id}${item.provenance?.trigger === 'auto' ? ' (auto)' : ''} · ${item.skill.name} · ${item.skill.description} · /skills keep ${item.id} or /skills discard ${item.id}`)
  for (const item of (store.quarantined?.() || [])) lines.push(`  quarantined ${item.name} · ${item.reason}`)
  if (!active.length && !pending.length) lines.push('  none yet · run /learn in a Claude terminal after useful work')
  return lines
}
