import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { compactEvidenceEnvelope, EVIDENCE_END, EVIDENCE_START, parseEvidenceEnvelope } from './evidence-citations.mjs'
import { CodexEventMapper } from './codex-event-mapper.mjs'
import { HermesEventMapper } from './hermes-event-mapper.mjs'

const sha = (value) => createHash('sha256').update(value).digest('hex')
const citation = (overrides = {}) => ({ v: 1, id: 'ev1_' + 'a'.repeat(24), source: { kind: 'project_prose', collection: 'repo', label: 'guide.md', path: 'docs/guide.md', revision: { kind: 'git', value: 'b'.repeat(40), indexedAt: '2026-07-25 10:00:00' } }, locator: { level: 'exact', heading: 'Guide', lineStart: 2, lineEnd: 2, charStart: 4, charEnd: 16, anchorBefore: 'evidence text', anchorAfter: 'evidence text' }, excerpt: 'evidence text', excerptSha256: sha('evidence text'), provenance: { capturedBy: 'project-context', retrievedAt: '2026-07-25 10:00:00', query: 'evidence', rank: 1, method: 'fts5_heading' }, assessment: { relevance: 'high', confidence: 'direct', warnings: ['UNCALIBRATED_RELEVANCE'] }, ...overrides })
const envelope = (item = citation()) => ({ v: 1, citations: [item], summary: { searchedCollections: ['repo'], directCount: 1, warningCodes: ['UNCALIBRATED_RELEVANCE'], status: 'weak_evidence' } })
const output = (value = envelope()) => `${EVIDENCE_START}${JSON.stringify(value)}${EVIDENCE_END}`

test('only the whitelisted project-context evidence method can attach a valid bounded envelope', () => {
  assert.equal(parseEvidenceEnvelope('mcp__project-context__search_context_evidence', output())?.citations.length, 1)
  assert.equal(parseEvidenceEnvelope('Bash', output()), null)
  assert.equal(parseEvidenceEnvelope('mcp__project-context__search_context_evidence', `${EVIDENCE_START}${JSON.stringify(envelope(citation({ source: { ...citation().source, path: '../secret' } })))}${EVIDENCE_END}`), null)
  assert.equal(parseEvidenceEnvelope('mcp__project-context__search_context_evidence', `${EVIDENCE_START}${JSON.stringify(envelope(citation({ source: { ...citation().source, path: 'https://signed.example/token' } })))}${EVIDENCE_END}`), null)
})

test('Codex and Hermes normalize the same project evidence envelope', () => {
  const codex = [], hermes = []
  new CodexEventMapper({ onEvent: (event) => codex.push(event) }).push({ type: 'item.completed', item: { id: 'one', type: 'mcp_tool_call', server: 'project-context', tool: 'search_context_evidence', result: output(), status: 'completed' } })
  const mapper = new HermesEventMapper({ onEvent: (event) => hermes.push(event) })
  mapper.push({ sessionUpdate: 'tool_call', toolCallId: 'two', kind: 'mcp', rawInput: { server: 'project-context', tool: 'search_context_evidence' } })
  mapper.push({ sessionUpdate: 'tool_call_update', toolCallId: 'two', kind: 'mcp', rawInput: { server: 'project-context', tool: 'search_context_evidence' }, status: 'completed', rawOutput: output() })
  assert.deepEqual(codex.find((event) => event.kind === 'tool_result').evidence, hermes.find((event) => event.kind === 'tool_result').evidence)
})

test('a lookalike Hermes MCP tool cannot mint project evidence', () => {
  const events = [], mapper = new HermesEventMapper({ onEvent: (event) => events.push(event) })
  mapper.push({ sessionUpdate: 'tool_call', toolCallId: 'wrong', kind: 'mcp', rawInput: { server: 'other-server', tool: 'search_context_evidence' } })
  mapper.push({ sessionUpdate: 'tool_call_update', toolCallId: 'wrong', kind: 'mcp', rawInput: { server: 'other-server', tool: 'search_context_evidence' }, status: 'completed', rawOutput: output() })
  assert.equal(events.find((event) => event.kind === 'tool_result').evidence, undefined)
})

test('event compaction preserves the identity and warning, never a partial excerpt', () => {
  const compact = compactEvidenceEnvelope(envelope(citation({ excerpt: 'x'.repeat(601), excerptSha256: sha('x'.repeat(601)) })), 0)
  assert.equal(compact.citations[0].id, citation().id)
  assert.equal(compact.citations[0].excerpt, undefined)
  assert.equal(compact.citations[0].locator.level, 'unavailable')
  assert.ok(compact.citations[0].assessment.warnings.includes('TRANSCRIPT_BOUNDED'))
})
