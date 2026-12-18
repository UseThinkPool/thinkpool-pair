/* probe-p0a-cross-resume.mjs — P0 spike (docs/specs/2026-08-24-cross-bridge-seamless-sessions.md).
   Proves the file-level mechanism of warm cross-machine resume WITHOUT a second Mac:
   start a session, "move" its ~/.claude/projects/<slug> dir by rename + byte-copy
   (exactly what a machine-to-machine copy is), then resume from the copy in a NEW
   process-shaped query and verify conversation context survived.

   The one thing this cannot test from one machine — whether Anthropic's server ties
   resume to the OAuth client that created the session — is covered in practice by
   /teleport shipping (moves sessions between devices under one account) and by both
   Macs running the same account + same SDK. Flags any server-side rejection loudly.

   Usage: node probe-p0a-cross-resume.mjs   (run from bridge/; uses the host's own
   Claude Code login, same as the bridge does). Exit 0 = warm resume PROVEN. */

import { query } from '@anthropic-ai/claude-agent-sdk'
import { rmSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'

const CODEWORD = `XQ${Math.random().toString(36).slice(2, 6).toUpperCase()}-BISON`

const cwd = join(tmpdir(), `tp-p0a-${Date.now()}`)
mkdirSync(cwd, { recursive: true })
execSync('git init -q', { cwd })

// ~/.claude/projects slug = REALPATH of cwd with / → - (macOS tmpdir /var → /private/var)
const slug = realpathSync(cwd).split('/').join('-')
const projectsDir = join(homedir(), '.claude', 'projects')
const slugDir = join(projectsDir, slug)

const ask = async ({ prompt, resume }) => {
  const q = query({
    prompt,
    options: {
      cwd,
      ...(resume ? { resume } : {}),
      maxTurns: 1,
      permissionMode: 'bypassPermissions',
      settingSources: [],
      strictMcpConfig: true,
      mcpServers: {},
    },
  })
  let sid = null
  let text = ''
  let err = null
  let subtype = null
  for await (const m of q) {
    if (m.type === 'system' && m.session_id) sid = m.session_id
    if (m.type === 'assistant') {
      for (const b of (m.message?.content || [])) if (b.type === 'text') text += b.text
    }
    if (m.type === 'result') {
      subtype = m.subtype
      if (m.is_error) err = (m.errors || []).map(String).join(' ') || m.result
    }
  }
  return { sid, text: text.trim(), err, subtype }
}

try {
  // Phase 1 — fresh session, plant the codeword.
  const a = await ask({ prompt: `Remember this codeword for later: ${CODEWORD}. Reply with exactly: STORED` })
  if (!a.sid || a.err) { console.error(`P0a FAIL (phase 1): sid=${a.sid} subtype=${a.subtype} err=${a.err}`); process.exit(2) }
  console.log(`phase 1 ok — session ${a.sid} stored codeword (reply: ${JSON.stringify(a.text)})`)
  if (!existsSync(slugDir)) { console.error(`P0a FAIL: no transcript dir at ${slugDir}`); process.exit(2) }
  const jsonl = readdirSync(slugDir).find((f) => f === `${a.sid}.jsonl`)
  if (!jsonl) { console.error(`P0a FAIL: no ${a.sid}.jsonl in ${slugDir}: ${readdirSync(slugDir).join(', ')}`); process.exit(2) }
  console.log(`transcript on disk: ${join(slugDir, jsonl)} (${readFileSync(join(slugDir, jsonl), 'utf8').length} bytes)`)

  // Phase 2 — simulate the other Mac: dir contents arrive as a byte copy.
  const backup = `${slugDir}.p0abackup`
  rmSync(backup, { recursive: true, force: true })
  cpSync(slugDir, backup, { recursive: true })   // the "copy"
  rmSync(slugDir, { recursive: true })           // machine A's original is gone
  cpSync(backup, slugDir, { recursive: true })   // machine B holds only the copy
  const b = await ask({ prompt: 'What was the codeword I asked you to remember? Reply with the codeword only.', resume: a.sid })
  console.log(`phase 2 resume reply: ${JSON.stringify(b.text)} (subtype=${b.subtype}${b.err ? ` err=${b.err}` : ''})`)
  if (b.err || !b.text.toUpperCase().includes(CODEWORD.toUpperCase())) {
    console.error(`P0a FAIL: warm resume lost context. err=${b.err} reply=${b.text}`)
    process.exit(3)
  }
  console.log('P0a PASS — query({resume}) works from a copied transcript dir; context survived.')
} finally {
  rmSync(cwd, { recursive: true, force: true })
  rmSync(slugDir, { recursive: true, force: true })
  rmSync(`${slugDir}.p0abackup`, { recursive: true, force: true })
}
