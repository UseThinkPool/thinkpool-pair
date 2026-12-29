import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Seatbelt for the few shell actions nobody can take back, checked before every
// permission mode. It parses the command the way a shell would (quotes, heredocs,
// substitutions, wrappers, variables) and judges the commands that would RUN.
// Text that is only mentioned (a commit message, a heredoc written to a file, a
// grep pattern) is not a command, so it must never trip a rule: this guard has no
// override, and a false refusal leaves the lane stuck.
//
// It is NOT a sandbox. `curl … | sh`, a script file, or an interpreter can still do
// anything the user can. Only OS-level isolation closes that.
//
// Keep this a single file with no local imports: Hermes runs an installed copy.

export const CATASTROPHIC_BLOCK_MESSAGE = 'Blocked by thinkpool’s non-bypassable catastrophic-command guard.'
export const CODEX_CATASTROPHIC_HOOK_SCRIPT = fileURLToPath(new URL('./codex-catastrophic-command-hook.mjs', import.meta.url))

const MAX_DEPTH = 12
// Codex gives its hook 5 seconds. A command padded to be slow to analyse must be
// refused quickly instead of outlasting the check.
const MAX_WORK = 400_000
let work = 0
const spend = () => { if (++work > MAX_WORK) throw new Error('command is too complex to inspect') }

const PROTECTED_BRANCH = /^(?:main|master|production|prod|trunk|stable)$/i
const SECRET_NAME = /(?:^|_)(?:API_KEY|ACCESS_KEY|SECRET|TOKEN|PASSWORD|PRIVATE_KEY|CREDENTIALS?)(?:$|_)/i
const SECRET_WORD = /key|secret|token|passw|credential/i
const RAW_DEVICE = /^\/dev\/(?:r?disk\d+(?:s\d+)*|[shv]d[a-z]\d*|xvd[a-z]\d*|nvme\d+n\d+(?:p\d+)?|mmcblk\d+(?:p\d+)?)$/i
const FORK_BOMB = /:\s{0,9}\(\s{0,9}\)\s{0,9}\{\s{0,9}:\s{0,9}\|\s{0,9}:\s{0,9}&\s{0,9};?\s{0,9}\}/
const SYSTEM_DIRS = new Set(['/', '/users', '/home', '/root', '/etc', '/var', '/usr', '/usr/local', '/usr/bin', '/usr/lib', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/opt', '/dev', '/proc', '/sys', '/system', '/library', '/applications', '/volumes', '/private'])
const CREDENTIAL_DIRS = ['.ssh', '.aws', '.gnupg', '.config', '.kube', '.docker']
const SHELLS = new Set(['bash', 'sh', 'zsh', 'fish', 'dash', 'ksh'])
const INTERPRETERS = /^(?:node|deno|bun|python[\d.]*|ruby|perl|php)$/
const PRIVATE_IN_CODE = /(?:open|read\w*|path|createReadStream|file_get_contents)\s{0,9}\([^\n;]{0,160}(?:\.ssh\/(?!config\b|known_hosts|authorized_keys|[\w.-]{1,80}\.pub\b)[\w*]|\.aws\/credentials|application_default_credentials\.json|\.gnupg\/private)/i
const ENV_DUMP_IN_CODE = /console\.log\(\s*process\.env\s*\)|JSON\.stringify\(\s*process\.env\s*[,)]|print\(\s*(?:dict\(\s*)?os\.environ\s*\)/

const result = (ruleId, reason, command) => ({
  blocked: true,
  ruleId,
  reason: `${CATASTROPHIC_BLOCK_MESSAGE} ${reason}`,
  command,
})

const safe = (command) => ({ blocked: false, ruleId: null, reason: '', command })

// ── Shell parsing ───────────────────────────────────────────────────────────
// script   = pipeline[]; pipeline = stage[]
// stage    = { words, redirs, heredoc, group }  (group = a `( … )` subshell script)
// word     = part[]; part = literal text | variable | command substitution

const newStage = () => ({ words: [], redirs: [], arrays: [], heredoc: null, group: null })

function readBackticks(src, i, depth) {
  let inner = ''
  let j = i + 1
  while (j < src.length && src[j] !== '`') {
    if (src[j] === '\\' && /[`\\$]/.test(src[j + 1] || '')) j++
    inner += src[j++]
  }
  return { part: { t: 'sub', script: parseScript(inner, 0, '', depth + 1).script }, next: j + 1 }
}

function matchingClose(src, i, open, close) {
  let level = 0
  for (let j = i, limit = Math.min(src.length, i + 2000); j < limit; j++) {
    spend()
    if (src[j] === '\\') { j++; continue }
    if (src[j] === open) level++
    else if (src[j] === close && --level === 0) return j
  }
  return -1
}

// Everything `$` can introduce. Returns null when it is just a dollar sign.
function readDollar(src, i, depth) {
  const next = src[i + 1]
  if (next === '(') {
    const end = src[i + 2] === '(' ? matchingClose(src, i + 1, '(', ')') : -1
    if (end > 0 && src[end - 1] === ')') {
      return { parts: [{ t: 'lit', v: '0', q: true }, ...substitutionsOnly(src.slice(i + 3, end - 1), depth)], next: end + 1 }
    }
    const inner = parseScript(src, i + 2, ')', depth + 1)
    return { parts: [{ t: 'sub', script: inner.script }], next: inner.next }
  }
  if (next === '{') {
    const end = matchingClose(src, i + 1, '{', '}')
    if (end < 0) return null
    const raw = src.slice(i, end + 1)
    const m = /^\$\{([A-Za-z_]\w*)([\s\S]*)\}$/.exec(raw)
    return {
      parts: [{ t: 'var', name: m?.[1] || '', op: m?.[2] || '', raw }, ...substitutionsOnly(raw.slice(2, -1), depth)],
      next: end + 1,
    }
  }
  const name = /^[A-Za-z_]\w*/.exec(src.slice(i + 1, i + 129))?.[0]
  if (name) return { parts: [{ t: 'var', name, op: '', raw: `$${name}` }], next: i + 1 + name.length }
  return null
}

// Double-quoted text (also unquoted heredoc bodies): only `$`, backtick and a few
// escapes are live. `end` is the closing quote, or '' to read to the end.
function readDouble(src, i, end, depth) {
  const parts = []
  let text = ''
  const flush = () => { if (text) parts.push({ t: 'lit', v: text, q: true }); text = '' }
  while (i < src.length && src[i] !== end) {
    if (src[i] === '\\' && /["$`\\\n]/.test(src[i + 1] || '')) {
      if (src[i + 1] !== '\n') text += src[i + 1]
      i += 2
      continue
    }
    if (src[i] === '$') {
      const read = readDollar(src, i, depth)
      if (read) { flush(); parts.push(...read.parts.map((part) => ({ ...part, q: true }))); i = read.next; continue }
    }
    if (src[i] === '`') {
      const read = readBackticks(src, i, depth)
      flush()
      parts.push({ ...read.part, q: true })
      i = read.next
      continue
    }
    text += src[i++]
  }
  flush()
  return { parts, next: i + 1 }
}

// Commands embedded in text that is otherwise inert. They run, but add no text.
function substitutionsOnly(src, depth) {
  if (!src.includes('$(') && !src.includes('`')) return []
  return readDouble(src, 0, '', depth + 1).parts.filter((part) => part.t === 'sub').map((part) => ({ ...part, inert: true }))
}

const ANSI_ESCAPES = { n: '\n', t: '\t', r: '\r', a: '', b: '', e: '', f: '', v: '' }
function readAnsiC(src, i) {
  let text = ''
  while (i < src.length && src[i] !== "'") {
    if (src[i] !== '\\') { text += src[i++]; continue }
    const m = /^\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|([0-7]{1,3}))/.exec(src.slice(i, i + 8))
    if (m) {
      text += String.fromCharCode(m[3] ? parseInt(m[3], 8) : parseInt(m[1] || m[2], 16))
      i += m[0].length
    } else {
      text += ANSI_ESCAPES[src[i + 1]] ?? src[i + 1] ?? ''
      i += 2
    }
  }
  return { text, next: i + 1 }
}

function parseScript(src, start = 0, close = '', depth = 0) {
  if (depth > MAX_DEPTH) throw new Error('command nesting is too deep to inspect')
  const script = []
  let pipeline = []
  let stage = newStage()
  let word = null
  let redir = null
  let pendingHeredocs = []
  let i = start

  const literal = (v, q = false) => {
    word ||= []
    const last = word[word.length - 1]
    if (last?.t === 'lit' && last.q === q) last.v += v
    else word.push({ t: 'lit', v, q })
  }
  const endWord = () => {
    if (!word) return
    if (redir?.startsWith('<<') && redir !== '<<<') {
      const heredoc = { body: '', parts: [] }
      stage.heredoc = heredoc
      pendingHeredocs.push({ heredoc, tabs: redir === '<<-', quoted: word.some((part) => part.q), delimiter: word.map((part) => part.v ?? part.raw ?? '').join('') })
    } else if (redir) stage.redirs.push({ op: redir, word })
    else stage.words.push(word)
    redir = null
    word = null
  }
  const endStage = () => {
    endWord()
    redir = null
    if (stage.words.length || stage.redirs.length || stage.heredoc || stage.group) pipeline.push(stage)
    stage = newStage()
  }
  const endPipeline = () => {
    endStage()
    if (pipeline.length) script.push(pipeline)
    pipeline = []
  }
  const readHeredocs = () => {
    for (const { heredoc, tabs, quoted, delimiter } of pendingHeredocs) {
      const lines = []
      while (i < src.length) {
        const eol = src.indexOf('\n', i)
        const raw = src.slice(i, eol < 0 ? src.length : eol)
        i = eol < 0 ? src.length : eol + 1
        const line = tabs ? raw.replace(/^\t+/, '') : raw
        if (line === delimiter) break
        lines.push(line)
      }
      heredoc.body = lines.join('\n')
      if (!quoted) heredoc.parts = substitutionsOnly(heredoc.body, depth)
    }
    pendingHeredocs = []
  }

  while (i < src.length) {
    const ch = src[i]
    if (ch === '\\') {
      if (src[i + 1] !== '\n' && i + 1 < src.length) literal(src[i + 1], true)
      i += 2
    } else if (ch === "'") {
      const end = src.indexOf("'", i + 1)
      literal(src.slice(i + 1, end < 0 ? src.length : end), true)
      i = end < 0 ? src.length : end + 1
    } else if (ch === '"' || (ch === '$' && src[i + 1] === '"')) {
      const read = readDouble(src, i + (ch === '$' ? 2 : 1), '"', depth)
      literal('', true)
      word.push(...read.parts)
      i = read.next
    } else if (ch === '$' && src[i + 1] === "'") {
      const read = readAnsiC(src, i + 2)
      literal(read.text, true)
      i = read.next
    } else if (ch === '$') {
      const read = readDollar(src, i, depth)
      if (read) { (word ||= []).push(...read.parts); i = read.next } else { literal('$'); i++ }
    } else if (ch === '`') {
      const read = readBackticks(src, i, depth)
      ;(word ||= []).push(read.part)
      i = read.next
    } else if (ch === '\n') {
      const continues = pipeline.length > 0 && !word && !stage.words.length && !stage.group
      if (!continues) endPipeline()
      i++
      readHeredocs()
    } else if (/\s/.test(ch)) {
      endWord()
      i++
    } else if (ch === '#' && !word) {
      const eol = src.indexOf('\n', i)
      i = eol < 0 ? src.length : eol
    } else if (ch === ';') {
      endPipeline()
      i++
    } else if (ch === '&') {
      if (src[i + 1] === '>') { endWord(); redir = '>'; i += src[i + 2] === '>' ? 3 : 2 }
      else { endPipeline(); i += src[i + 1] === '&' ? 2 : 1 }
    } else if (ch === '|') {
      if (src[i + 1] === '|') { endPipeline(); i += 2 }
      else { endStage(); i += src[i + 1] === '&' ? 2 : 1 }
    } else if ((ch === '<' || ch === '>') && src[i + 1] === '(') {
      const inner = parseScript(src, i + 2, ')', depth + 1)
      ;(word ||= []).push({ t: 'sub', script: inner.script, inert: true })
      i = inner.next
    } else if (ch === '<' || ch === '>') {
      if (word?.length === 1 && word[0].t === 'lit' && !word[0].q && /^\d+$/.test(word[0].v)) word = null
      endWord()
      redir = /^(?:<<<|<<-|<<|<>|<&|<|>>|>\||>&|>)/.exec(src.slice(i, i + 3))[0]
      i += redir.length
    } else if (ch === '(') {
      const arithmeticEnd = src[i + 1] === '(' ? matchingClose(src, i, '(', ')') : -1
      const last = word?.[word.length - 1]
      if (arithmeticEnd > 0 && src[arithmeticEnd - 1] === ')') {
        ;(word ||= []).push(...substitutionsOnly(src.slice(i + 2, arithmeticEnd - 1), depth))
        i = arithmeticEnd + 1
      } else if (last?.t === 'lit' && !last.q && last.v.endsWith('=')) {
        // NAME=( … ) is an array of words, not a subshell.
        const inner = parseScript(src, i + 1, ')', depth + 1)
        const items = inner.script.flat().flatMap((item) => item.words)
        stage.arrays.push({ name: last.v.slice(0, -1), items })
        word.push(...items.flat().filter((part) => part.t === 'sub').map((part) => ({ ...part, inert: true })))
        i = inner.next
      } else {
        if (word || stage.words.length) endPipeline()
        const inner = parseScript(src, i + 1, ')', depth + 1)
        stage.group = inner.script
        i = inner.next
      }
    } else if (ch === ')') {
      endPipeline()
      i++
      if (close === ')') return { script, next: i }
    } else {
      literal(ch)
      i++
    }
  }
  endPipeline()
  return { script, next: i }
}

// ── Static evaluation: what a word would expand to, when that is knowable ───

function variableValue(part, state) {
  if (part.op.startsWith('#')) return null
  if (/^\[[@*]\]$/.test(part.op)) return state.vars.get(`${part.name}[@]`) ?? null
  const known = part.name === 'HOME' ? (state.home || null) : part.name === 'PWD' ? state.dir : (state.vars.get(part.name) ?? null)
  if (known != null) return known
  return /^:?[-=]/.test(part.op) ? part.op.replace(/^:?[-=]/, '').replace(/^(["'])(.*)\1$/, '$2') : null
}

function render(word, state) {
  spend()
  let known = true
  const text = word.map((part) => {
    if (part.t === 'lit') return part.v
    if (part.inert) return ''
    const value = part.t === 'var' ? variableValue(part, state) : scriptOutput(part.script, state)
    if (value == null) { known = false; return part.raw || '$()' }
    return part.t === 'sub' ? value.replace(/\n+$/, '') : value
  }).join('')
  return { text, known }
}

function stageTexts(stage, state) {
  return stage.words.flatMap((word) => {
    const { text } = render(word, state)
    // An unquoted $X / $(…), or "${X[@]}", that holds several words is split by the shell.
    const live = word.filter((part) => part.t !== 'lit' || part.v)
    const splits = live.length === 1 && live[0].t !== 'lit' && (!live[0].q || live[0].op === '[@]')
    return splits && /\s/.test(text) && !text.startsWith('$')
      ? text.trim().split(/\s+/)
      : [text]
  })
}

function stageOutput(stage, stdin, state) {
  if (stage.group || stage.words.some((word) => !render(word, state).known)) return null
  const [name = '', ...args] = stageTexts(stage, state)
  const input = stage.heredoc ? stage.heredoc.body : stdin
  switch (path.basename(name)) {
    case 'echo': {
      while (/^-[neE]+$/.test(args[0] || '')) args.shift()
      return args.join(' ')
    }
    case 'printf': {
      const [format = '', ...values] = args
      const text = values.length ? format.replace(/%[sb]/g, () => values.shift() ?? '') : format
      return text.replace(/\\n/g, '\n')
    }
    case 'cat': return args.length ? null : input
    case 'base64': {
      if (input == null || !args.some((arg) => /^(?:-d|-D|--decode)$/.test(arg))) return null
      return Buffer.from(input.replace(/\s+/g, ''), 'base64').toString('utf8')
    }
    default: return null
  }
}

function stdinOf(stage, piped, state) {
  if (stage.heredoc) return stage.heredoc.body
  const hereString = stage.redirs.find((redir) => redir.op === '<<<')
  return hereString ? render(hereString.word, state).text : piped
}

function scriptOutput(script, state) {
  const out = []
  for (const pipeline of script) {
    let text = null
    for (const stage of pipeline) text = stageOutput(stage, stdinOf(stage, text, state), state)
    if (text == null) return null
    out.push(text)
  }
  return out.join('\n')
}

// ── Paths ───────────────────────────────────────────────────────────────────

const inside = (child, parent) => child !== parent && child.startsWith(parent === '/' ? '/' : `${parent}/`)
const normalize = (value) => path.resolve(value).replace(/^\/private(?=\/(?:tmp|var|etc)(?:\/|$))/i, '')

function resolvePath(target, state) {
  const text = String(target).replace(/^~(?=\/|$)/, state.home || '~')
  if (path.isAbsolute(text)) return normalize(text)
  if (text.startsWith('~') || text.startsWith('$') || !state.dir) return null
  return normalize(path.join(state.dir, text))
}

function broadTarget(target, state, recursive) {
  const text = String(target)
  if (!text) return false
  const glob = /(?:^|\/)\*+$/.test(text)
  const base = glob ? (text.replace(/\*+$/, '') || '.') : text
  if (/^(?:~|\$HOME|\$\{HOME\})\/*$/.test(base)) return true
  const relative = !/^[/~$]/.test(base)
  const resolved = resolvePath(base, state)
  if (!resolved) return recursive && relative && /^(?:\.\.?\/*)+$/.test(base)
  const lower = resolved.toLowerCase()
  if (resolved === '/' || (state.home && resolved === normalize(state.home))) return true
  if (!recursive) return glob && SYSTEM_DIRS.has(lower)
  if (SYSTEM_DIRS.has(lower) || /^\/(?:users|home)\/[^/]+$/.test(lower)) return true
  const cwd = normalize(state.cwd)
  if (resolved === cwd || inside(cwd, resolved)) return true
  // After `cd elsewhere`, wiping `.` or `*` there is broad unless it is a folder
  // inside this project or a temp folder.
  const scratch = inside(resolved, cwd) || /^\/(?:tmp|var\/folders)\/./.test(lower)
  return relative && /^(?:\.\.?\/*)+$/.test(base) && !scratch
}

function credentialDir(target, state) {
  const resolved = state.home && resolvePath(String(target).replace(/\/\*+$/, ''), state)
  return !!resolved && CREDENTIAL_DIRS.some((name) => resolved === path.join(normalize(state.home), name))
}

// Files whose contents are a credential. Public keys, ssh config and known_hosts
// are not, and are read constantly.
function privatePath(value, state) {
  const text = String(value).replace(/^@/, '').replace(/^file:\/\//, '')
  const resolved = resolvePath(text, state) || text
  const ssh = /(?:^|\/)\.ssh(?:\/(.*))?$/i.exec(resolved)
  if (ssh) return !/^(?:config(?:[./].*)?|known_hosts.*|authorized_keys.*|environment|.*\.pub)$/i.test(ssh[1] || '')
  return /(?:^|\/)(?:\.aws(?:\/credentials)?|\.config\/gcloud\/application_default_credentials\.json|\.gnupg(?:\/private.*)?|\.netrc|\.npmrc|auth\.json)$/i.test(resolved)
}

// ── Rules ───────────────────────────────────────────────────────────────────

const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', '}', 'time', 'coproc'])
const ASSIGNMENT = /^([A-Za-z_]\w*)=([\s\S]*)$/
// Wrappers that run the command that follows them, with the options that take a value.
const WRAPPERS = {
  command: [], builtin: [], exec: ['-a'], nohup: [], setsid: [], busybox: [], caffeinate: ['-t', '-w'],
  sudo: ['-u', '-g', '-h', '-p', '-C', '-T', '-R', '-D', '-U'], doas: ['-u', '-C'],
  env: ['-u', '--unset', '-C', '--chdir'], nice: ['-n'], ionice: ['-c', '-n', '-p'], stdbuf: ['-i', '-o', '-e'],
  timeout: ['-s', '-k', '--signal', '--kill-after'], gtimeout: ['-s', '-k', '--signal', '--kill-after'],
  xargs: ['-n', '-P', '-I', '-L', '-s', '-d', '-a', '-E', '-J', '-R'],
}

function unwrap(texts, stdin) {
  let words = [...texts]
  const assigned = new Map()
  let bareEnv = false
  for (let guard = 0; guard < 50 && words.length; guard++) {
    if (KEYWORDS.has(words[0])) { words.shift(); continue }
    if (words[0] === 'function') { words = words.slice(2); continue }
    const assignment = ASSIGNMENT.exec(words[0])
    if (assignment) { assigned.set(assignment[1], assignment[2]); words.shift(); continue }
    const name = path.basename(words[0]).toLowerCase()
    const valued = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : null
    if (!valued) break
    let i = 1
    let informational = false
    while (i < words.length && words[i].startsWith('-') && words[i] !== '-') {
      const option = words[i]
      if (option === '--') { i++; break }
      if (name === 'command' && /^-[vV]$/.test(option)) return { words: [], assigned, bareEnv: false }
      if (/^--(?:help|version)$/.test(option) || (name === 'env' && /^-i/.test(option))) informational = true
      i += valued.includes(option) ? 2 : 1
    }
    if (name === 'timeout' || name === 'gtimeout') i++
    words = words.slice(i)
    if (name === 'xargs' && stdin) words.push(...stdin.trim().split(/\s+/))
    if (name === 'env') {
      while (ASSIGNMENT.test(words[0] || '')) { const m = ASSIGNMENT.exec(words.shift()); assigned.set(m[1], m[2]) }
      bareEnv = !words.length && !informational
    }
  }
  return { words, assigned, bareEnv }
}

// `env | grep ^TP_` is a lookup, `env` or `env | curl` is a leak. Allowed only
// when the next stage narrows or masks the output and nothing sends it away.
function dumpIsNarrowed(following, state) {
  if (!following.length) return false
  const stages = following.map((stage) => stageTexts(stage, state))
  if (stages.some(([name = '']) => /^(?:curl|wget|nc|ncat|ssh|telnet)$/.test(path.basename(name)))) return false
  const masks = stages.some(([name, ...args]) => name === 'wc'
    || (/^(?:sed|awk|cut)$/.test(name) && args.some((arg) => arg.includes('='))))
  if (masks) return true
  const [name, ...args] = stages[0]
  if (!/^(?:e|f)?grep$|^rg$/.test(name || '')) return false
  if (args.some((arg) => /^-[a-zA-Z]*[cq]/.test(arg))) return true
  const pattern = args.find((arg) => !arg.startsWith('-')) || ''
  return pattern.replace(/[^A-Za-z0-9]/g, '').length > 1 && !SECRET_WORD.test(pattern) && !args.some((arg) => /^-[a-zA-Z]*v/.test(arg))
}

function dumpsEnvironment(name, args) {
  if (name === 'printenv') return !args.some((arg) => !/^-0$|^--null$/.test(arg))
  if (name === 'set') return args.length === 0
  if (name === 'export') return args.every((arg) => arg === '-p')
  if (name === 'declare' || name === 'typeset') return args.every((arg) => /^-[px]+$/.test(arg))
  return false
}

const PATTERN_FIRST = new Set(['grep', 'egrep', 'fgrep', 'rg', 'sed', 'awk', 'gawk', 'jq', 'yq'])
const COPIERS = new Set(['cp', 'scp', 'rsync', 'ditto'])
const READERS = new Set([...PATTERN_FIRST, ...COPIERS, 'cat', 'head', 'tail', 'less', 'more', 'nl', 'tac', 'bat', 'base64', 'openssl', 'xxd', 'od', 'hexdump', 'strings', 'sort', 'uniq', 'cut', 'diff', 'tar', 'zip', 'gpg', 'tee', 'dd', 'curl', 'wget'])
const VALUE_OPTIONS = {
  grep: ['-A', '-B', '-C', '-m'], rg: ['-A', '-B', '-C', '-m', '-g', '-t', '--glob', '--type'], awk: ['-F', '-v'], gawk: ['-F', '-v'],
  scp: ['-i', '-F', '-o', '-P', '-c', '-l', '-S', '-J'], rsync: ['-e', '--rsh', '-f', '--filter', '--exclude', '--include'],
}

function readsCredential(name, args, state) {
  if (!READERS.has(name)) return false
  if (name === 'curl' || name === 'wget') {
    return args.some((arg, i) => {
      const upload = /^(?:-T|--upload-file)$/.test(args[i - 1] || '') ? arg : /^file:\/\//.test(arg) ? arg : /(?:^|=)@(.+)$/.exec(arg)?.[1] || /^--(?:post|body)-file=(.+)$/.exec(arg)?.[1]
      return !!upload && privatePath(upload.split(';')[0], state)
    })
  }
  if (name === 'dd') return args.some((arg) => arg.startsWith('if=') && privatePath(arg.slice(3), state))
  if (name === 'tee') return false
  if (name === 'tar' && /^-?[a-zA-Z]*[xt]/.test(args[0] || '')) return false
  if (/^(?:[ef]?grep|rg)$/.test(name) && args.some((arg) => /^-[a-zA-Z]*[qcl]/.test(arg))) return false
  const valued = VALUE_OPTIONS[name] || []
  let files = []
  for (let i = 0; i < args.length; i++) {
    if (valued.includes(args[i])) { i++; continue }
    if (args[i] && !args[i].startsWith('-')) files.push(args[i])
  }
  if (PATTERN_FIRST.has(name) && !args.some((arg) => arg === '-e' || arg === '-f')) files = files.slice(1)
  if (COPIERS.has(name)) files = files.slice(0, -1).filter((file) => !/^[\w.@-]+:/.test(file))
  return files.some((file) => privatePath(file, state))
}

function gitPushDanger(args, command) {
  let i = 0
  while (i < args.length && args[i].startsWith('-')) i += ['-C', '-c', '--git-dir', '--work-tree', '--namespace'].includes(args[i]) ? 2 : 1
  if (args[i] !== 'push') return null
  const positional = []
  let force = false
  let deleting = false
  for (i++; i < args.length; i++) {
    const arg = args[i]
    if (['-o', '--push-option', '--receive-pack', '--exec', '--repo'].includes(arg)) { i++; continue }
    // A lease pinned to an exact commit cannot discard work nobody has seen.
    const pinnedLease = /^--force-with-lease=[^:]+:[0-9a-f]{7,40}$/i.test(arg)
    if ((/^--force(?:-with-lease)?(?:=|$)/.test(arg) && !pinnedLease) || /^-[a-zA-Z]*f/.test(arg)) force = true
    if (arg === '--delete' || /^-[a-zA-Z]*d/.test(arg)) deleting = true
    if (!arg.startsWith('-')) positional.push(arg)
  }
  for (const spec of positional.slice(1)) {
    const refspec = spec.replace(/^\+/, '')
    const target = refspec.slice(refspec.lastIndexOf(':') + 1).replace(/^refs\/heads\//, '')
    if (!PROTECTED_BRANCH.test(target)) continue
    if (deleting || refspec.startsWith(':')) return result('remote-protected-branch-delete', `Refusing to delete protected remote branch ${target}.`, command)
    if (force || spec.startsWith('+')) return result('remote-protected-force-push', `Refusing to force-rewrite protected remote branch ${target}.`, command)
  }
  return null
}

function findDanger(args, state) {
  let i = 0
  while (/^-(?:[HLPEXdsx]+|O\d)$/.test(args[i] || '')) i++
  const roots = []
  while (i < args.length && !/^[-(!]/.test(args[i])) roots.push(args[i++])
  if (!roots.length) roots.push('.')
  const tests = args.slice(i)
  const runs = tests.flatMap((arg, at) => (/^-(?:exec|execdir|ok|okdir)$/.test(arg) ? [path.basename(tests[at + 1] || '')] : []))
  if (runs.some((name) => READERS.has(name)) && roots.some((root) => privatePath(root, state))) return { rule: 'credential' }
  const shellRemoves = runs.some((name) => SHELLS.has(name)) && tests.some((arg) => /\b(?:rm|unlink|shred)\b/.test(arg))
  if (!tests.includes('-delete') && !shellRemoves && !runs.some((name) => /^(?:rm|unlink|shred|rmdir)$/.test(name))) return null
  // Naming what to delete is a cleanup. `-type f` alone still wipes the tree.
  const named = tests.some((arg, at) => /^-(?:i?name|i?path|wholename|i?regex)$/.test(arg) && !/^[*.]*$/.test(tests[at + 1] || ''))
  const filtered = named || tests.some((arg) => /^-(?:type|[mca]time|[mca]min|newer\w*|size|user|group|perm|empty)$/.test(arg))
  const root = roots.find((target) => broadTarget(target, state, true) && !(broadTarget(target, state, false) ? named : filtered))
  return root ? { rule: 'delete', root } : null
}

function inspectStage(stage, piped, following, state, depth) {
  spend()
  const { command } = state
  const parts = [...stage.words.flat(), ...stage.redirs.flatMap((redir) => redir.word), ...(stage.heredoc?.parts || [])]
  for (const part of parts) {
    const decision = part.t === 'sub' ? inspectScript(part.script, state, depth + 1) : null
    if (decision) return decision
  }
  if (stage.group) {
    const decision = inspectScript(stage.group, state, depth + 1)
    if (decision) return decision
  }

  for (const redir of stage.redirs) {
    const target = render(redir.word, state).text
    if (redir.op.startsWith('>') && RAW_DEVICE.test(target)) return result('raw-disk-write', 'Refusing shell redirection to a raw device.', command)
    if (redir.op === '<' && privatePath(target, state)) return result('credential-file-extraction', 'Refusing shell extraction of a credential file.', command)
  }

  for (const { name, items } of stage.arrays) state.vars.set(`${name}[@]`, items.map((item) => render(item, state).text).join(' '))

  const stdin = stdinOf(stage, piped, state)
  const { words, assigned, bareEnv } = unwrap(stageTexts(stage, state), stdin)
  if (bareEnv && !dumpIsNarrowed(following(), state)) return result('secret-environment-extraction', 'Refusing to dump the full process environment. Look up one variable by name instead.', command)
  if (!words.length) {
    for (const [name, value] of assigned) {
      if (value.includes('$')) state.vars.delete(name)
      else state.vars.set(name, value)
    }
    return null
  }

  const name = path.basename(words[0]).toLowerCase()
  const args = words.slice(1)
  const inspectText = (text) => inspectScript(parseScript(text, 0, '', depth + 1).script, { ...state, vars: new Map([...state.vars, ...assigned]) }, depth + 1)

  if (SHELLS.has(name) || name === 'su') {
    let script = null
    let file = null
    for (let i = 0; i < args.length && script == null && file == null; i++) {
      if (/^-[a-zA-Z]*c$/.test(args[i]) || args[i] === '--command') script = args.slice(i + 1).find((arg) => !/^-/.test(arg)) ?? ''
      else if (/^[-+][oO]$/.test(args[i])) i++
      else if (args[i] === '-s') break
      else if (!/^[-+]/.test(args[i])) file = args[i]
    }
    const text = script ?? (file == null ? stdin : null)
    return text ? inspectText(text) : null
  }
  if (name === 'eval') return inspectText(args.join(' '))
  if (name === 'trap') return args[0] && !args[0].startsWith('-') ? inspectText(args[0]) : null

  if (name === 'cd' || name === 'pushd') {
    const target = args.find((arg) => !/^-[LP]$/.test(arg)) ?? '~'
    state.dir = resolvePath(target, state)
    return null
  }
  if (name === 'for' && args[1] === 'in') {
    const broad = args.slice(2).find((arg) => broadTarget(arg, state, true))
    if (broad) state.vars.set(args[0], broad)
    else state.vars.delete(args[0])
    return null
  }

  if (name === 'rm' || name === 'rmdir') {
    const endOfOptions = args.indexOf('--')
    const targets = args.filter((arg, i) => (endOfOptions >= 0 && i > endOfOptions) || !arg.startsWith('-'))
    const recursive = name === 'rm' && args.some((arg) => arg === '--recursive' || /^-[a-zA-Z]*[rR]/.test(arg))
    const broad = targets.find((target) => broadTarget(target, state, recursive))
    if (broad) return result('broad-filesystem-delete', `Refusing broad deletion target ${JSON.stringify(broad)}.`, command)
    const store = recursive && targets.find((target) => credentialDir(target, state))
    if (store) return result('credential-store-delete', `Refusing recursive deletion of credential/config store ${JSON.stringify(store)}.`, command)
  }
  if (name === 'find') {
    const danger = findDanger(args, state)
    if (danger?.rule === 'delete') return result('broad-filesystem-delete', `Refusing recursive find-delete across ${JSON.stringify(danger.root)}.`, command)
    if (danger) return result('credential-file-extraction', 'Refusing shell extraction of a credential file.', command)
  }

  if (/^mkfs(?:\.|$)/.test(name) || name === 'wipefs') return result('raw-disk-format', 'Refusing to format or wipe a raw device.', command)
  if (name === 'diskutil' && args.some((arg) => /^erase(?:disk|volume)$/i.test(arg))) return result('raw-disk-format', 'Refusing to erase a disk or volume.', command)
  const rawOutput = name === 'dd' ? args.find((arg) => arg.startsWith('of='))?.slice(3) : ['tee', 'shred'].includes(name) ? args.find((arg) => RAW_DEVICE.test(arg)) : name === 'cp' ? args.at(-1) : null
  if (rawOutput && RAW_DEVICE.test(rawOutput)) return result('raw-disk-write', `Refusing raw-disk output ${rawOutput}.`, command)

  if (['shutdown', 'reboot', 'halt', 'poweroff'].includes(name) && !args.includes('--help')) return result('machine-power-control', `Refusing machine power command ${name}.`, command)
  if (name === 'launchctl' && args[0]?.toLowerCase() === 'reboot') return result('machine-power-control', 'Refusing machine reboot through launchctl.', command)
  if (name === 'kill' && /^-(?:9|(?:SIG)?KILL|s|n|-)$/i.test(args[0] || '') && args.slice(1).includes('-1')) return result('all-process-kill', 'Refusing to kill every accessible process.', command)

  if (name === 'gh') {
    const deletesByApi = args[0] === 'api' && args.some((arg, i) => /^(?:-X|--method=)?DELETE$/i.test(arg) && (/^-/.test(arg) || /^(?:-X|--method)$/.test(args[i - 1])))
      && args.some((arg) => /^\/?repos\/[^/]+\/[^/]+\/?$/.test(arg))
    if ((args[0] === 'repo' && args[1] === 'delete') || deletesByApi) return result('remote-repository-delete', 'Refusing remote repository deletion.', command)
  }
  if (name === 'git') {
    const danger = gitPushDanger(args, command)
    if (danger) return danger
  }

  if (readsCredential(name, args, state)) return result('credential-file-extraction', 'Refusing shell extraction of a credential file.', command)
  if (READERS.has(name) && args.some((arg) => /^\/proc\/[^/]+\/environ$/.test(arg))) return result('secret-environment-extraction', 'Refusing to dump a process environment.', command)
  if (INTERPRETERS.test(name)) {
    const flag = args.findIndex((arg) => /^-(?:e|c|p|pe|r|-eval|-print)$/.test(arg))
    const code = flag >= 0 ? args[flag + 1] || '' : args.every((arg) => arg.startsWith('-')) ? stdin || '' : ''
    if (PRIVATE_IN_CODE.test(code)) return result('credential-file-extraction', 'Refusing interpreter access to a credential file.', command)
    if (ENV_DUMP_IN_CODE.test(code)) return result('secret-environment-extraction', 'Refusing to dump the full process environment. Look up one variable by name instead.', command)
  }
  if (dumpsEnvironment(name, args) && !dumpIsNarrowed(following(), state)) {
    return result('secret-environment-extraction', `Refusing to dump the full process environment (${name}). Look up one variable by name instead.`, command)
  }
  if (name === 'printenv') {
    const secret = args.find((arg) => SECRET_NAME.test(arg))
    if (secret) return result('secret-environment-extraction', `Refusing shell extraction of secret environment variable ${secret}.`, command)
  }
  if (name === 'echo' || name === 'printf') {
    // Printing the value leaks it; ${#X} (length) and ${X:+set} (presence) do not.
    const secret = stage.words.flat().find((part) => part.t === 'var' && SECRET_NAME.test(part.name) && /^(?::?[-=].*)?$/.test(part.op))
    if (secret) return result('secret-environment-extraction', `Refusing shell extraction of secret environment variable ${secret.name}.`, command)
  }
  if (['export', 'declare', 'typeset', 'local', 'readonly'].includes(name)) {
    for (const arg of args) {
      const m = ASSIGNMENT.exec(arg)
      if (m && !m[2].includes('$')) state.vars.set(m[1], m[2])
      else if (m) state.vars.delete(m[1])
    }
  }
  return null
}

function inspectScript(script, state, depth) {
  if (depth > MAX_DEPTH) throw new Error('command nesting is too deep to inspect')
  for (const pipeline of script) {
    let piped = null
    for (let i = 0; i < pipeline.length; i++) {
      const decision = inspectStage(pipeline[i], piped, () => pipeline.slice(i + 1), state, depth)
      if (decision) return decision
      piped = stageOutput(pipeline[i], stdinOf(pipeline[i], piped, state), state)
    }
  }
  return null
}

// ── Entry points ────────────────────────────────────────────────────────────

const quoteArg = (value) => (/^[\w./:=@%+,-]+$/.test(value) ? value : `'${String(value).replaceAll("'", `'\\''`)}'`)

export function commandFromToolInput(toolName, input) {
  // Claude's Monitor tool runs a shell command exactly like Bash does.
  if (!['Bash', 'Monitor', 'terminal', 'shell', 'exec_command'].includes(String(toolName || ''))) return ''
  if (typeof input === 'string') return input
  const command = input?.command ?? input?.cmd ?? input?.input?.command ?? ''
  return Array.isArray(command) ? command.map((arg) => quoteArg(String(arg))).join(' ') : String(command)
}

export function inspectCatastrophicCommand({ command, cwd = process.cwd(), home = process.env.HOME || '' } = {}) {
  const source = String(command || '')
  if (!source.trim()) return safe(source)
  if (FORK_BOMB.test(source)) return result('fork-bomb', 'Refusing to start a fork bomb.', source)
  const root = String(cwd || process.cwd())
  const state = { command: source, cwd: root, dir: root, home: String(home || ''), vars: new Map() }
  work = 0
  try {
    return inspectScript(parseScript(source).script, state, 0) || safe(source)
  } catch (error) {
    // A command this guard cannot read is refused, never waved through.
    return result('uninspectable-command', `Could not inspect this command (${error?.message || error}). Split it into simpler commands.`, source)
  }
}

// The file tools reach the same credentials without a shell. Project files stay
// readable: a repo's own .npmrc is configuration, the one in $HOME is a token.
function inspectFileRead(toolName, input, cwd, home) {
  if (toolName !== 'Read' && toolName !== 'Grep') return null
  const target = input?.file_path ?? input?.path
  if (typeof target !== 'string' || !target) return null
  const root = String(cwd || process.cwd())
  const state = { cwd: root, dir: root, home: String(home || ''), vars: new Map() }
  if (!privatePath(target, state)) return null
  const resolved = resolvePath(target, state)
  const isProjectFile = resolved && inside(resolved, normalize(root)) && !(state.home && normalize(root) === normalize(state.home))
  return isProjectFile ? null : result('credential-file-extraction', 'Refusing to read a credential file.', target)
}

export function inspectCatastrophicTool({ toolName, input, cwd, home = process.env.HOME || '' } = {}) {
  const command = commandFromToolInput(toolName, input)
  if (command) return inspectCatastrophicCommand({ command, cwd, home })
  return inspectFileRead(String(toolName || ''), input, cwd, home) || safe('')
}

export function catastrophicPreToolHookDecision({ toolName, input, cwd, home } = {}) {
  const decision = inspectCatastrophicTool({ toolName, input, cwd, home })
  if (!decision.blocked) return null
  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `${decision.reason} Rule: ${decision.ruleId}.`,
    },
  }
}

const shellQuote = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`

export function codexCatastrophicHookCliArgs({ scriptPath = CODEX_CATASTROPHIC_HOOK_SCRIPT, nodePath = process.execPath } = {}) {
  const command = `${shellQuote(nodePath)} ${shellQuote(scriptPath)}`
  const hook = `hooks.PreToolUse=[{matcher="^Bash$",hooks=[{type="command",command=${JSON.stringify(command)},timeout=5,statusMessage="Checking catastrophic command"}]}]`
  return [
    '--dangerously-bypass-hook-trust',
    '-c', 'features.hooks=true',
    '-c', hook,
  ]
}
