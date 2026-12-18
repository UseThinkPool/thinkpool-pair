import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { THINKPOOL_PROJECT_SKILLS_ENV, hermesProjectSkillEnv, runtimeSkillManifest } from './runtime-skill-parity.mjs'

test('one canonical body is discoverable by Claude, Codex, and Hermes adapters', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-runtime-skills-'))
  try {
    const canonical = path.join(root, '.claude', 'skills', 'fixture')
    const projectionRoot = path.join(root, '.agents', 'skills')
    fs.mkdirSync(canonical, { recursive: true })
    fs.mkdirSync(projectionRoot, { recursive: true })
    fs.writeFileSync(path.join(canonical, 'SKILL.md'), '---\nname: fixture\ndescription: Safe parity fixture.\n---\n\nReturn FIXTURE_OK.\n')
    fs.symlinkSync(path.relative(projectionRoot, canonical), path.join(projectionRoot, 'fixture'), 'dir')

    const manifest = runtimeSkillManifest(root, { checkedAt: 'fixture' })
    assert.equal(manifest.skills.length, 1)
    assert.deepEqual(Object.fromEntries(Object.entries(manifest.skills[0].runtimes).map(([runtime, state]) => [runtime, state.discoverable])), {
      claude: true,
      codex: true,
      hermes: true,
    })
    assert.equal(fs.readFileSync(path.join(projectionRoot, 'fixture', 'SKILL.md'), 'utf8'), fs.readFileSync(path.join(canonical, 'SKILL.md'), 'utf8'))
    assert.deepEqual(hermesProjectSkillEnv(path.join(root, 'nested')), { [THINKPOOL_PROJECT_SKILLS_ENV]: path.join(root, '.claude', 'skills') })
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
