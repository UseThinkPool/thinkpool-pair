#!/usr/bin/env node
/* Contract test for the home-dir serve guard (resolveServeDir).
   Spec: docs/specs/2026-06-30-bridge-home-dir-guard.md
   Run: node bridge/test-serve-dir.mjs  (exit 0 = all invariants hold) */
import { resolveServeDir } from './serve-dir.mjs'

let fails = 0
const ok = (cond, msg) => { if (!cond) { console.error('✗', msg); fails++ } else { console.log('✓', msg) } }

const HOME = '/home/conrad'
const REPO = '/home/conrad/ThinkPool'

// Precedence: explicit bind > remembered > default.
ok(resolveServeDir({ bound: REPO, remembered: '/x', defaultDir: HOME, home: HOME }).dir === REPO, 'explicit bind wins')
ok(resolveServeDir({ remembered: REPO, defaultDir: HOME, home: HOME }).dir === REPO, 'remembered dir wins over default')
ok(resolveServeDir({ defaultDir: REPO, home: HOME }).dir === REPO, 'falls back to the launch dir')

// The core fix: an UNBOUND, never-served room must NOT auto-serve from $HOME.
const trap = resolveServeDir({ defaultDir: HOME, home: HOME })
ok(trap.refuse === true && trap.reason === 'home', 'refuses to auto-serve an unbound room from $HOME')
ok(resolveServeDir({ defaultDir: HOME + '/', home: HOME }).refuse === true, 'home match is path-normalized (trailing slash)')

// A real repo launch dir is served and flagged for the caller to remember.
const good = resolveServeDir({ defaultDir: REPO, home: HOME })
ok(good.refuse === false && good.fromDefault === true, 'a non-home launch dir serves + is flagged fromDefault (to remember)')

// An explicit bind / remembered dir is NOT flagged fromDefault (already persisted).
ok(resolveServeDir({ bound: REPO, defaultDir: HOME, home: HOME }).fromDefault !== true, 'explicit bind is not re-remembered')
ok(resolveServeDir({ remembered: REPO, defaultDir: HOME, home: HOME }).fromDefault !== true, 'remembered dir is not re-remembered')

// A DELIBERATE bind to home is honoured (only the auto path is guarded).
ok(resolveServeDir({ bound: HOME, home: HOME }).refuse === false, 'an explicit bind to home is honoured (user choice)')
// A remembered=home (shouldn't happen, since we never remember home) is also not refused — guard is auto-only.
ok(resolveServeDir({ remembered: HOME, home: HOME }).refuse === false, 'remembered dir is never re-guarded')

// Nothing at all → refuse.
ok(resolveServeDir({ home: HOME }).refuse === true && resolveServeDir({}).refuse === true, 'no dir anywhere → refuse')

if (fails) { console.error(`\n${fails} serve-dir check(s) failed`); process.exit(1) }
console.log('\nall serve-dir checks passed')
