// no-claude-credential-reads.test.mjs: the bridge never reads a Claude.ai login
// credential or calls Anthropic with one. Anthropic's Claude Code terms: developers
// "may not collect, store, or intermediate Claude.ai credentials or session tokens".
// The OAuth plan-meter reader (keychain / .credentials.json → /api/oauth/usage) was
// removed for this; this test keeps it from coming back.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const DIR = dirname(fileURLToPath(import.meta.url))
const FORBIDDEN = [
  [/claudeAiOauth/, 'reads the Claude.ai OAuth credential object'],
  [/Claude Code-credentials/, 'reads the Claude Code keychain item'],
  [/\.credentials\.json/, 'reads the Claude Code credentials file'],
  [/api\/oauth\/usage/, 'calls the Claude.ai OAuth usage endpoint'],
]

test('no shipped bridge module reads Claude.ai login credentials', () => {
  const pkg = JSON.parse(readFileSync(join(DIR, 'package.json'), 'utf8'))
  const shipped = (pkg.files || []).filter((f) => /\.m?js$/.test(f))
  assert.ok(shipped.length > 20, 'package.json files list resolved')
  const hits = []
  for (const file of shipped) {
    const src = readFileSync(join(DIR, file), 'utf8')
    for (const [re, why] of FORBIDDEN) if (re.test(src)) hits.push(`${file}: ${why}`)
  }
  assert.deepEqual(hits, [])
})

test('every .mjs on disk is covered, not only the files list', () => {
  const hits = []
  for (const file of readdirSync(DIR).filter((f) => /\.mjs$/.test(f) && !/\.test\.mjs$/.test(f) && f !== 'no-claude-credential-reads.test.mjs')) {
    const src = readFileSync(join(DIR, file), 'utf8')
    for (const [re, why] of FORBIDDEN) if (re.test(src)) hits.push(`${file}: ${why}`)
  }
  assert.deepEqual(hits, [])
})
