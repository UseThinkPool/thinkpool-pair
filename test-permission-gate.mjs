#!/usr/bin/env node
/* Contract test for the structured-session permission gate.
   Enforces docs/specs/2026-06-15-paired-permission-safe-doc-writes.md.
   Run: node bridge/test-permission-gate.mjs  (exit 0 = all invariants hold) */
import { classifyRisk, isSafeDocWrite as safeDocWrite, autoAllow as gate } from './claude-session.mjs'

// The terminal's project folder: safe-doc writes are exempt only inside it.
const cwd = '/Users/max/Projects/thinkpool'
const isSafeDocWrite = (toolName, input) => safeDocWrite(toolName, input, cwd)
const autoAllow = (o) => gate({ cwd, ...o })

let fails = 0
const ok = (cond, msg) => { if (!cond) { console.error('✗', msg); fails++ } else { console.log('✓', msg) } }
const w  = (p) => ({ file_path: p })

// ── isSafeDocWrite predicate ──
ok(isSafeDocWrite('Write', w('.claude/SESSIONS/wizard/2026-06-15.md')), 'SESSIONS wizard fragment is safe-doc')
ok(isSafeDocWrite('Write', w('/Users/max/Projects/thinkpool/.claude/SESSIONS/eli5/2026-06-15-1.md')), 'abs SESSIONS path is safe-doc')
ok(isSafeDocWrite('Edit',  w('CLAUDE.md')), 'root CLAUDE.md is safe-doc')
ok(isSafeDocWrite('Write', w('src/hooks/CLAUDE.md')), 'zone CLAUDE.md is safe-doc')
ok(!isSafeDocWrite('Write', w('src/App.jsx')), 'src file is NOT safe-doc')
ok(!isSafeDocWrite('Write', w('docs/SESSIONS-notes.md')), 'lookalike (not .claude/SESSIONS/) is NOT safe-doc')
ok(!isSafeDocWrite('Write', w('notes/MYCLAUDE.md')), 'MYCLAUDE.md is NOT safe-doc')
ok(!isSafeDocWrite('Bash', { command: 'echo hi > .claude/SESSIONS/x.md' }), 'Bash is never safe-doc (write-tools only)')

// ── Invariant 1: safe-doc writes auto-allow in DEFAULT mode (no card) ──
ok(autoAllow({ toolName: 'Write', input: w('.claude/SESSIONS/wizard/x.md'), mode: 'default' }), 'INV1 SESSIONS write auto in default')
ok(autoAllow({ toolName: 'Edit',  input: w('CLAUDE.md'), mode: 'default' }), 'INV1 CLAUDE.md edit auto in default')

// ── Invariant 2: other writes still card in DEFAULT mode ──
ok(!autoAllow({ toolName: 'Write', input: w('src/App.jsx'), mode: 'default' }), 'INV2 src write cards in default')
ok(!autoAllow({ toolName: 'Edit',  input: w('api/chat.js'), mode: 'default' }), 'INV2 api edit cards in default')

// ── Invariant 3: Bash / network / high are unaffected by the safe-doc allowlist ──
ok(!autoAllow({ toolName: 'Bash', input: { command: 'npm run build' }, mode: 'default' }), 'INV3 medium Bash cards in default')
ok(!autoAllow({ toolName: 'Bash', input: { command: 'rm -rf dist' }, mode: 'default' }), 'INV3 destructive Bash cards in default')
ok(!autoAllow({ toolName: 'WebFetch', input: { url: 'https://x' }, mode: 'default' }), 'INV3 network cards in default')
ok(classifyRisk('Bash', { command: 'git push --force' }) === 'high', 'INV3 force-push classed high')

// ── Invariant 4: existing mode behavior unchanged for other paths ──
ok(autoAllow({ toolName: 'Write', input: w('src/App.jsx'), mode: 'acceptEdits' }), 'INV4 acceptEdits auto-approves src write')
ok(!autoAllow({ toolName: 'Bash', input: { command: 'rm -rf x' }, mode: 'acceptEdits' }), 'INV4 acceptEdits still cards destructive Bash')
ok(autoAllow({ toolName: 'Bash', input: { command: 'rm -rf x' }, mode: 'bypassPermissions' }), 'INV4 bypass auto-approves everything')
ok(autoAllow({ toolName: 'Read', input: w('src/App.jsx'), mode: 'default' }), 'reads auto-approve (low) in default')
ok(autoAllow({ toolName: 'Write', input: w('src/App.jsx'), mode: 'default', alwaysAllow: new Set(['Write:medium']) }), 'always-allow signature auto-approves')

if (fails) { console.error(`\n${fails} FAILED`); process.exit(1) }
console.log('\nall permission-gate invariants hold')
