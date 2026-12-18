import { createFlowReviewReceipt } from './review-receipt.mjs'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

// Registration is deliberately best effort. A public proof is an optional
// projection of a completed Flow receipt, so an unavailable web API must never
// change the review verdict or hold terminal completion.
export async function registerPublicProof({
  webBase,
  token,
  room,
  sourceCid,
  sourceTerminalId,
  receipt,
  fetcher = fetch,
  timeoutMs = 1800,
} = {}) {
  if (!webBase || !token || !room || !UUID.test(sourceCid || '') || !UUID.test(sourceTerminalId || '')) {
    return { ok: false, reason: 'unavailable' }
  }

  let canonical
  try {
    canonical = createFlowReviewReceipt(receipt)
  } catch {
    return { ok: false, reason: 'invalid-receipt' }
  }
  if (canonical.outcome !== 'pass' || !canonical.verified || !canonical.scope?.held) {
    return { ok: false, reason: 'ineligible' }
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetcher(`${webBase.replace(/\/$/, '')}/api/proof-receipt`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        action: 'register',
        code: room,
        sourceCid,
        sourceTerminalId,
        receipt: canonical,
      }),
      signal: controller.signal,
    })
    return response.ok ? { ok: true } : { ok: false, reason: `http-${response.status}` }
  } catch (error) {
    return { ok: false, reason: error?.name === 'AbortError' ? 'timeout' : 'network' }
  } finally {
    clearTimeout(timeout)
  }
}
