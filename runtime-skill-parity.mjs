import fs from 'node:fs'
import path from 'node:path'

export const THINKPOOL_PROJECT_SKILLS_ENV = 'THINKPOOL_PROJECT_SKILLS_DIR'
export const PROJECT_SKILL_RUNTIMES = Object.freeze(['claude', 'codex', 'hermes'])

export function resolveProjectSkillsDir(startDir, { fsImpl = fs } = {}) {
  let cursor = path.resolve(startDir || process.cwd())
  while (true) {
    const candidate = path.join(cursor, '.claude', 'skills')
    try { if (fsImpl.statSync(candidate).isDirectory()) return candidate } catch { /* keep walking */ }
    const parent = path.dirname(cursor)
    if (parent === cursor) return null
    cursor = parent
  }
}

export function hermesProjectSkillEnv(cwd, options = {}) {
  const skillsDir = resolveProjectSkillsDir(cwd, options)
  return skillsDir ? { [THINKPOOL_PROJECT_SKILLS_ENV]: skillsDir } : {}
}

const frontmatterValue = (text, key) => {
  const block = String(text).match(/^---\s*\n([\s\S]*?)\n---(?:\s*\n|$)/)?.[1] || ''
  return block.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'))?.[1]?.trim().replace(/^['"]|['"]$/g, '') || ''
}

export function canonicalProjectSkills(repoRoot, { fsImpl = fs } = {}) {
  const skillsDir = path.join(path.resolve(repoRoot), '.claude', 'skills')
  let names = []
  try { names = fsImpl.readdirSync(skillsDir).sort() } catch { return [] }
  return names.flatMap((directory) => {
    const file = path.join(skillsDir, directory, 'SKILL.md')
    try {
      if (!fsImpl.statSync(file).isFile()) return []
      const body = fsImpl.readFileSync(file, 'utf8')
      return [{
        name: frontmatterValue(body, 'name') || directory,
        directory,
        description: frontmatterValue(body, 'description'),
        canonicalFile: path.relative(repoRoot, file),
        bytes: Buffer.byteLength(body),
      }]
    } catch { return [] }
  })
}

export function runtimeSkillManifest(repoRoot, { fsImpl = fs, checkedAt = new Date().toISOString() } = {}) {
  const root = path.resolve(repoRoot)
  const skills = canonicalProjectSkills(root, { fsImpl }).map((skill) => {
    const canonical = path.join(root, skill.canonicalFile)
    const codexFile = path.join(root, '.agents', 'skills', skill.directory, 'SKILL.md')
    let body = ''
    try { body = fsImpl.readFileSync(canonical, 'utf8') } catch { /* canonical scan already reported it */ }
    const projectPaths = [...body.matchAll(/`(\.claude\/skills\/[^`\s]+)`/g)]
      .map((match) => match[1].replace(/[),.;:]+$/, ''))
      .filter((reference) => !/[<>{}*]/.test(reference))
    const missingProjectPaths = [...new Set(projectPaths.filter((reference) => {
      try { return !fsImpl.existsSync(path.join(root, reference)) } catch { return true }
    }))]
    let codexExact = false
    try { codexExact = fsImpl.realpathSync(codexFile) === fsImpl.realpathSync(canonical) } catch { /* missing */ }
    return {
      ...skill,
      dependencies: { status: missingProjectPaths.length ? 'missing' : 'project-paths-checked', missing: missingProjectPaths },
      runtimes: {
        claude: { discoverable: true, body: 'canonical', path: skill.canonicalFile },
        codex: { discoverable: codexExact, body: codexExact ? 'canonical-symlink' : 'missing', path: path.relative(root, codexFile) },
        hermes: { discoverable: true, body: 'canonical-external-dir', path: skill.canonicalFile, tools: ['skills_list', 'skill_view'] },
      },
    }
  })
  return {
    schemaVersion: 1,
    checkedAt,
    canonicalDirectory: '.claude/skills',
    runtimes: PROJECT_SKILL_RUNTIMES,
    skills,
  }
}
