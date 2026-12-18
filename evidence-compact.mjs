// Browser-safe evidence bounding shared by the bridge and replay client.
// Parsing and digest verification stay in evidence-citations.mjs (Node-only).
export const EVIDENCE_CAP = 8

export function compactEvidenceEnvelope(envelope, maxExcerpt = 600) {
  if (!envelope?.citations?.length) return envelope
  return { ...envelope, citations: envelope.citations.slice(0, EVIDENCE_CAP).map((citation) => {
    if (typeof citation.excerpt !== 'string' || citation.excerpt.length <= maxExcerpt) return citation
    return { ...citation, excerpt: undefined, excerptSha256: undefined, locator: { ...citation.locator, level: 'unavailable' }, assessment: { ...citation.assessment, confidence: 'unavailable', warnings: [...new Set([...citation.assessment.warnings, 'TRANSCRIPT_BOUNDED', 'SOURCE_UNAVAILABLE'])].slice(0, 8) } }
  }) }
}
