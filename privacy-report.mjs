import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const cleanHost = (value) => {
  try { return new URL(value).host } catch { return null }
}

const readJson = (file, fallback) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}

const displayPath = (value, home) => {
  const resolved = path.resolve(String(value || ''))
  return resolved === home ? '~' : resolved.startsWith(`${home}${path.sep}`) ? `~${resolved.slice(home.length)}` : resolved
}

export function buildPrivacyReport({
  home = os.homedir(),
  cwd = process.cwd(),
  env = process.env,
  exists = fs.existsSync,
  read = readJson,
} = {}) {
  const configDir = path.join(home, '.thinkpool-pair')
  const dirs = read(path.join(configDir, 'dirs.json'), {}) || {}
  const served = read(path.join(configDir, 'served.json'), {}) || {}
  const providers = read(path.join(configDir, 'providers.json'), []) || []
  const legacyProvider = read(path.join(configDir, 'provider.json'), null)
  let defaultDir = ''
  try { defaultDir = fs.readFileSync(path.join(configDir, 'default-dir'), 'utf8').trim() } catch { /* not configured */ }

  const projectDirs = new Set([cwd, defaultDir, ...Object.values(dirs), ...Object.values(served)].filter(Boolean).map((p) => displayPath(p, home)))
  const providerHosts = new Set([
    ...providers.map((provider) => cleanHost(provider?.baseUrl)),
    cleanHost(legacyProvider?.baseUrl),
  ].filter(Boolean))
  const supabaseHost = cleanHost(env.TP_SUPABASE_URL || 'https://db.thinkpool.io')
  const webHost = cleanHost(env.TP_WEB_BASE || 'https://thinkpool.io')

  const localRecords = [
    ['Saved login', 'auth.json', exists(path.join(configDir, 'auth.json')), 'refresh token and account identity'],
    ['Provider registry', 'providers.json', exists(path.join(configDir, 'providers.json')), 'provider endpoint, model, and API key'],
    ['Bridge keypair', 'bridge-key.json', exists(path.join(configDir, 'bridge-key.json')), 'private key used to open browser-sealed provider keys'],
    ['Agent picker visibility', 'agent-visibility.json', exists(path.join(configDir, 'agent-visibility.json')), 'which installed runtimes are hidden from terminal pickers'],
    ['Room directories', 'dirs.json / served.json', exists(path.join(configDir, 'dirs.json')) || exists(path.join(configDir, 'served.json')), 'room-to-project directory mappings'],
    ['Bridge logs', 'update.log and service logs', exists(path.join(configDir, 'update.log')), 'update and background-service diagnostics'],
  ]

  return {
    generatedAt: new Date().toISOString(),
    configDir: displayPath(configDir, home),
    projectDirs: [...projectDirs].sort(),
    localRecords,
    outbound: [
      [webHost, 'thinkpool configuration, linking, version checks, and product APIs'],
      [supabaseHost, 'authentication, room database, storage, and realtime transport'],
      ['registry.npmjs.org', 'package installation and updates initiated with npm or npx'],
      ...[...providerHosts].sort().map((host) => [host, 'AI provider selected on this bridge']),
    ].filter(([host]) => host),
    remote: [
      ['thinkpool cloud receives', 'account/profile data; room membership and metadata; room chat; cleaned terminal output; terminal and room events; attachments; operational request metadata'],
      ['thinkpool cloud does not receive as a repository', 'a crawled copy of the project directory or repository file tree'],
      ['Readable provider key', 'stored locally by the bridge; thinkpool relays only a browser-sealed envelope'],
      ['AI prompts and code context', 'sent by the local coding agent to the selected AI provider; content depends on that runtime and the task'],
    ],
    limits: [
      'Coding-agent runtimes and commands can contact domains beyond the bridge list above.',
      'thinkpool room transcripts are readable by thinkpool infrastructure today; they are not end-to-end encrypted.',
      'This report describes configured access. It is not a packet capture or a guarantee that a third-party agent obeys the same boundary.',
    ],
  }
}

export function formatPrivacyReport(report) {
  const yn = (value) => value ? 'present' : 'not present'
  const lines = [
    '',
    '  thinkpool PRIVACY REPORT',
    `  generated ${report.generatedAt}`,
    '',
    '  LOCAL ACCESS',
    `  Bridge configuration: ${report.configDir}`,
    ...report.projectDirs.map((dir) => `  Project directory:     ${dir}`),
    '',
    '  LOCAL RECORDS',
    ...report.localRecords.map(([label, file, present, contains]) => `  ${label}: ${yn(present)} (${file})\n    contains: ${contains}`),
    '',
    '  OUTBOUND DOMAINS',
    ...report.outbound.map(([host, reason]) => `  ${host}\n    ${reason}`),
    '',
    '  REMOTE DATA',
    ...report.remote.map(([label, detail]) => `  ${label}:\n    ${detail}`),
    '',
    '  IMPORTANT LIMITS',
    ...report.limits.map((line) => `  - ${line}`),
    '',
    '  Full data map: https://thinkpool.io/privacy#data',
    '',
  ]
  return lines.join('\n')
}

export function runPrivacyReport(options) {
  const report = buildPrivacyReport(options)
  process.stdout.write(formatPrivacyReport(report))
  return report
}
