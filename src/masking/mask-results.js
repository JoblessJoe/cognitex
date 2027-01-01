/**
 * Model-free masking of stale tool output ("observation masking").
 *
 * Tool output is most of an agent's context (~84% in JetBrains' SWE-agent
 * study, arXiv 2508.21433), and hiding old output cuts cost about as well as
 * an LLM summary while keeping the conversation itself verbatim. Idea from
 * `@maskpoint/dsh`; the in-place replacement follows dsh's own
 * `tool-result-pruner` protocol exactly: per result, a `compaction/prune`
 * shadow price immediately followed by a content-only `tool/result`
 * replacement citing the original, so the token meter stays exact and the
 * full original stays in the append-only log (see recall.js).
 *
 * Masking runs in batches, not every step: each rewrite of old history makes
 * a local model re-read the prompt from that point (llama.cpp only reuses
 * the KV cache up to the first changed token).
 *
 * The scanning and content helpers are pure over a session-shaped object, so
 * the tests can drive them without a running harness.
 */

import { record, errData, sha256 } from '../infra/ledger.js'
import { outdatedReadMarker, staleMarker } from './mask-markers.js'

/**
 * Replacement content: a short preview plus a marker telling the model how
 * to get the rest back. Non-text blocks (images) keep their place.
 * @param {any[]} blocks - original tool-result content.
 * @param {number} seq - seq of the node being masked; recall walks back from it.
 * @param {number} previewChars
 * @param {(text: string, seq: number) => string} [markerFor]
 */
export function maskedContent(blocks, seq, previewChars, markerFor = staleMarker) {
  const text = blocks.filter(b => b?.type === 'text').map(b => b.text).join('\n')
  const head = text.slice(0, previewChars).trimEnd()
  const marker = markerFor(text, seq)
  const out = []
  let placed = false
  for (const block of blocks) {
    if (block?.type !== 'text') {
      out.push(block)
      continue
    }
    if (placed) continue
    placed = true
    out.push({ ...block, text: head.length > 0 ? `${head}\n…\n${marker}` : marker })
  }
  return out
}

/**
 * Mask `candidates` in place through dsh's prune protocol.
 * @param {any} session - live dsh session (`append`).
 * @param {{ seq: number, event: any, message: any, reason?: string }[]} candidates - a `reason`
 *   marks an outdated file read (superseded-reads.js): no preview, a different marker.
 * @param {{ previewChars: number, estimate: (message: any) => number, freeze: (message: any) => any }} deps
 * @returns {{ masked: number, tokensSaved: number, items: { seq: number, outdated: boolean, tokensBefore: number, tokensAfter: number, beforeSha256: string, afterSha256: string }[] }}
 *   `items`: what changed, with sha256 of the text before and after, for the ledger.
 */
export function maskResults(session, candidates, { previewChars, estimate, freeze }) {
  let masked = 0
  let tokensSaved = 0
  const items = []
  const textOf = m => (Array.isArray(m?.content) ? m.content.filter(b => b?.type === 'text').map(b => b.text).join('\n') : '')
  for (const candidate of candidates) {
    const { seq, event, message } = candidate
    const markerFor = candidate.reason === undefined
      ? staleMarker
      : (_text, at) => outdatedReadMarker(candidate, at)
    const preview = candidate.reason === undefined ? previewChars : 0
    const replacement = freeze({ ...message, content: maskedContent(message.content, seq, preview, markerFor) })
    const before = estimate(message)
    const after = estimate(replacement)
    if (after >= before) continue
    session.append('compaction/prune', {
      shadowedRange: { start: seq, end: seq },
      shadowedSeqs: [seq],
      shadowedTokenCount: before,
    })
    const surfaceOp = { op: 'replace', startSeq: seq, endSeq: seq }
    try {
      session.append('tool/result', { ...event.data, message: replacement }, { surfaceOp, sourceEventSeqs: [seq] })
    } catch (error) {
      record(session, 'error', errData('maskResults: replace failed; prune closed with the unchanged message', error, { seq }))
      // The prune armed a claim the next event must consume. Close it with the
      // unchanged message, else the next unrelated replace breaks the session.
      session.append('tool/result', { ...event.data }, { surfaceOp, sourceEventSeqs: [seq] })
      throw error
    }
    masked += 1
    tokensSaved += before - after
    items.push({
      seq, outdated: candidate.reason !== undefined, tokensBefore: before, tokensAfter: after,
      beforeSha256: sha256(textOf(message)), afterSha256: sha256(textOf(replacement)),
    })
  }
  return { masked, tokensSaved, items }
}
