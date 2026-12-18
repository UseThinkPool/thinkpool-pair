#!/usr/bin/env node

import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { minify } from 'terser'

const BRIDGE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(BRIDGE, '..')
const DEFAULT_OUT = join(BRIDGE, '.publish-package')
const MANIFEST = 'publish-manifest.json'
const GUARD = 'publish-guard.mjs'

function inside(parent, candidate) {
  const rel = relative(parent, candidate)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function safeOutput(requested) {
  const out = resolve(requested || DEFAULT_OUT)
  if (
    out === BRIDGE ||
    out === ROOT ||
    (!inside(BRIDGE, out) && !inside(resolve(tmpdir()), out))
  ) {
    throw new Error(`refusing unsafe package output path: ${out}`)
  }
  return out
}

function sourceFile(name) {
  const file = resolve(BRIDGE, name)
  if (!inside(BRIDGE, file)) throw new Error(`package file escapes bridge/: ${name}`)
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`package file must be a regular file: ${name}`)
  return { file, stat }
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function writeLikeSource(target, content, sourceStat) {
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
  chmodSync(target, sourceStat.mode & 0o777)
}

async function emitModule(source, target, stat) {
  const result = await minify(readFileSync(source, 'utf8'), {
    module: true,
    compress: {
      passes: 2,
      unsafe: false,
    },
    mangle: {
      toplevel: true,
    },
    format: {
      comments: false,
      shebang: true,
    },
    sourceMap: false,
  })
  if (!result.code) throw new Error(`minifier produced no code for ${relative(BRIDGE, source)}`)
  writeLikeSource(target, `${result.code}\n`, stat)
}

export async function buildPackage(requestedOut) {
  const out = safeOutput(requestedOut)
  const sourcePackage = JSON.parse(readFileSync(join(BRIDGE, 'package.json'), 'utf8'))
  const sourceFiles = [...new Set(sourcePackage.files || [])]
  if (!sourceFiles.length) throw new Error('bridge/package.json has no package files')

  rmSync(out, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })

  let sourceModuleBytes = 0
  let artifactModuleBytes = 0
  let minifiedModules = 0

  for (const name of sourceFiles) {
    const { file, stat } = sourceFile(name)
    const target = join(out, name)
    if (name.endsWith('.mjs')) {
      await emitModule(file, target, stat)
      sourceModuleBytes += stat.size
      artifactModuleBytes += statSync(target).size
      minifiedModules++
    } else {
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(file, target)
      chmodSync(target, stat.mode & 0o777)
    }
  }

  const guardSource = sourceFile(GUARD)
  await emitModule(guardSource.file, join(out, GUARD), guardSource.stat)

  let licence = null
  for (const candidate of [join(BRIDGE, 'LICENSE'), join(ROOT, 'LICENSE')]) {
    if (!existsSync(candidate)) continue
    const stat = lstatSync(candidate)
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`LICENSE must be a regular file: ${candidate}`)
    copyFileSync(candidate, join(out, 'LICENSE'))
    chmodSync(join(out, 'LICENSE'), stat.mode & 0o777)
    licence = 'LICENSE'
    break
  }

  const artifactFiles = [...sourceFiles, GUARD, MANIFEST, ...(licence ? [licence] : [])]
  const artifactPackage = {
    ...sourcePackage,
    files: [...new Set(artifactFiles)],
    scripts: {
      prepack: `node ${GUARD}`,
      prepublishOnly: `node ${GUARD}`,
    },
    thinkpoolArtifact: {
      format: 1,
      kind: 'minified',
      manifest: MANIFEST,
    },
  }
  delete artifactPackage.devDependencies
  writeFileSync(join(out, 'package.json'), `${JSON.stringify(artifactPackage, null, 2)}\n`)

  const hashedFiles = ['package.json', ...artifactPackage.files.filter((name) => name !== MANIFEST)]
  const hashes = Object.fromEntries(hashedFiles.map((name) => [name, sha256(join(out, name))]))
  const manifest = {
    format: 1,
    package: artifactPackage.name,
    version: artifactPackage.version,
    kind: 'minified',
    minifiedModules,
    sourceModuleBytes,
    artifactModuleBytes,
    files: hashes,
  }
  writeFileSync(join(out, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`)

  return {
    out,
    manifest,
    ratio: sourceModuleBytes ? artifactModuleBytes / sourceModuleBytes : 1,
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { out, manifest, ratio } = await buildPackage(process.argv[2])
    process.stdout.write(
      `MINIFIED PACKAGE: ${out}\n` +
      `${manifest.minifiedModules} modules · ${manifest.sourceModuleBytes} → ${manifest.artifactModuleBytes} bytes (${(ratio * 100).toFixed(1)}%)\n`,
    )
  } catch (error) {
    process.stderr.write(`MINIFIED PACKAGE: FAIL\n${error?.stack || error}\n`)
    process.exitCode = 1
  }
}
