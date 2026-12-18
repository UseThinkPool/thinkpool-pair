#!/usr/bin/env node
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PAIR_CLI, pairCli } from './command-guidance.mjs'

const dir = path.dirname(fileURLToPath(import.meta.url))

assert.equal(PAIR_CLI, 'npx thinkpool-pair@latest')
assert.equal(pairCli('uninstall-service'), 'npx thinkpool-pair@latest uninstall-service')
assert.equal(pairCli('uninstall-service', 'ABC123'), 'npx thinkpool-pair@latest uninstall-service ABC123')

for (const file of ['account.mjs', 'bridge.mjs', 'provider.mjs', 'serve-consent.mjs', 'service.mjs', 'bridge-service.sh']) {
  const source = fs.readFileSync(path.join(dir, file), 'utf8')
  const executable = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/^\s*#.*$/gm, '')

  assert.doesNotMatch(executable, /\bnpx thinkpool-pair(?!@latest)\b/, `${file} prints a cache-prone bare npx command`)
  assert.doesNotMatch(executable, /\bthinkpool-pair (?:install-service|uninstall-service)\b/, `${file} wrongly assumes a global install`)
}

const readme = fs.readFileSync(path.join(dir, 'README.md'), 'utf8')
assert.match(readme, /npx thinkpool-pair@latest uninstall-service <ROOM>/)

console.log('✓ every executable bridge hint uses npx thinkpool-pair@latest')
