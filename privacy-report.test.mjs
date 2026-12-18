import assert from 'node:assert/strict'
import test from 'node:test'
import { buildPrivacyReport, formatPrivacyReport } from './privacy-report.mjs'

test('privacy report lists configured boundaries without exposing provider secrets', () => {
  const files = new Set(['/home/max/.thinkpool-pair/auth.json', '/home/max/.thinkpool-pair/providers.json', '/home/max/.thinkpool-pair/agent-visibility.json'])
  const values = new Map([
    ['/home/max/.thinkpool-pair/dirs.json', { ABC123: '/work/project' }],
    ['/home/max/.thinkpool-pair/served.json', {}],
    ['/home/max/.thinkpool-pair/providers.json', [{ name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api', key: 'secret-value' }]],
    ['/home/max/.thinkpool-pair/provider.json', null],
  ])
  const report = buildPrivacyReport({
    home: '/home/max',
    cwd: '/work/current',
    env: {},
    exists: (file) => files.has(file),
    read: (file, fallback) => values.has(file) ? values.get(file) : fallback,
  })
  const output = formatPrivacyReport(report)

  assert.match(output, /openrouter\.ai/)
  assert.match(output, /\/work\/project/)
  assert.match(output, /not end-to-end encrypted/)
  assert.match(output, /Agent picker visibility: present/)
  assert.doesNotMatch(output, /secret-value/)
})
