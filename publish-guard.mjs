#!/usr/bin/env node

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

function readJson(file, label) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    throw new Error(`${label} is missing or invalid`)
  }
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

export function verifyPublishArtifact(root = HERE) {
  const pkg = readJson(join(root, 'package.json'), 'package.json')
  if (pkg.thinkpoolArtifact?.kind !== 'minified' || pkg.thinkpoolArtifact?.format !== 1) {
    throw new Error('raw bridge source cannot be packed or published; run node build-package.mjs first')
  }

  const manifestName = pkg.thinkpoolArtifact.manifest
  const manifest = readJson(join(root, manifestName), manifestName)
  if (
    manifest.kind !== 'minified' ||
    manifest.format !== 1 ||
    manifest.package !== pkg.name ||
    manifest.version !== pkg.version
  ) {
    throw new Error('minified package manifest does not match package identity')
  }

  if (!manifest.minifiedModules || manifest.artifactModuleBytes >= manifest.sourceModuleBytes) {
    throw new Error('package manifest does not prove a smaller minified module set')
  }

  for (const [name, expected] of Object.entries(manifest.files || {})) {
    const file = join(root, name)
    if (!existsSync(file)) throw new Error(`manifest file is missing: ${name}`)
    if (sha256(file) !== expected) throw new Error(`manifest hash mismatch: ${name}`)
  }

  const declared = new Set(['package.json', ...(pkg.files || []).filter((name) => name !== manifestName)])
  const hashed = new Set(Object.keys(manifest.files || {}))
  for (const name of declared) {
    if (!hashed.has(name)) throw new Error(`published file is not integrity-bound: ${name}`)
  }
  for (const name of hashed) {
    if (!declared.has(name)) throw new Error(`manifest contains an undeclared file: ${name}`)
  }

  for (const name of pkg.files || []) {
    if (name.endsWith('.map')) throw new Error(`source map cannot be published: ${name}`)
  }

  return { pkg, manifest }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { pkg, manifest } = verifyPublishArtifact()
    process.stderr.write(`PUBLISH GUARD: PASS — ${pkg.name}@${pkg.version}, ${manifest.minifiedModules} minified modules\n`)
  } catch (error) {
    process.stderr.write(`PUBLISH GUARD: BLOCKED — ${error.message || error}\n`)
    process.exitCode = 1
  }
}
