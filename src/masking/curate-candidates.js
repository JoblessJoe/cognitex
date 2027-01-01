import { parseSeq } from './recall.js'
import { isMaskedMessage, textChars } from './mask-markers.js'
import { currentSurfaceResult, resolveRecallId } from './recall-ids.js'

/** Why a recall id cannot be dropped (or the resolved candidate) — one id's verdict for `curateCandidates`. */
function classifyCurateId(session, raw, minChars) {
  const id = String(raw)
  const seq = parseSeq(raw)
  if (seq === undefined) return { skipped: { id, reason: 'not a recall id' } }
  // An id whose original is gone from the log entirely is unknown — recall
  // could not restore it either, so curate has nothing to act on.
  if (!resolveRecallId(session, seq)) return { skipped: { id, reason: `no tool result at seq ${seq}` } }
  const event = currentSurfaceResult(session, seq)
  if (event === undefined) {
    // Valid id (recallable) but its replacement is no longer on the surface —
    // it was compacted away. Nothing left to drop; recall_output still works.
    return { skipped: { id, reason: `not on the surface anymore (compacted); recall_output still restores id "${id}"` } }
  }
  const message = session.deriveEventMessage(event)
  if (!message || !Array.isArray(message.content) || message.isError) return { skipped: { id, reason: 'not a restorable tool result' } }
  if (isMaskedMessage(message, event, session)) return { skipped: { id, reason: 'already hidden' } }
  const chars = textChars(message.content)
  if (chars < minChars) return { skipped: { id, reason: 'below minChars' } }
  return { candidate: { seq: event.seq, event, message, chars } }
}

/**
 * Resolve explicit recall ids to the tool results the `curate` tool should
 * drop. Unlike `staleToolResults` there is no age gate: the model names what
 * it has consumed, so a result that is still fresh on the surface is a valid
 * target. The size floor (`minChars`) applies to what is still visible — a
 * result that is already masked is already gone (its original stays in the
 * append-only log for `recall_output`), so there is nothing left to free.
 *
 * Resolution is two-part so an id from an older marker is never reported as
 * unknown just because it left the surface:
 *   1. `resolveRecallId` (transitive, like recall) — if the original is gone
 *      from the log entirely, the id is unknown ("no tool result at seq X").
 *   2. `currentSurfaceResult` — the live surface node the id resolves to, if
 *      any; when the id is valid but no longer on the surface (its replacement
 *      was compacted away) it is skipped as "not on the surface anymore", not
 *      unknown — `recall_output` still restores it.
 * @param {any} session - `{ surface: { nodes }, eventAt(seq), deriveEventMessage(event) }`.
 * @param {unknown[]} ids - recall ids, one per id visible in a marker.
 * @param {{ minChars?: number }} [options]
 * @returns {{ found: { seq: number, event: any, message: any, chars: number }[],
 *   skipped: { id: string, reason: string }[] }}
 */
export function curateCandidates(session, ids, { minChars = 0 } = {}) {
  const found = []
  const skipped = []
  for (const raw of Array.isArray(ids) ? ids : []) {
    const verdict = classifyCurateId(session, raw, minChars)
    if (verdict.candidate) found.push(verdict.candidate)
    else skipped.push(verdict.skipped)
  }
  return { found, skipped }
}

/**
 * The anti-thrashing gate for `curate`: a mid-task drop re-prefills the prompt
 * from the first changed byte, so it is only worth it when the freed payload is
 * large. Per the spec a candidate is dropped when it is big enough on its own
 * (`tokens >= batch`) or when the whole call frees enough at once
 * (`total >= batch`); otherwise it is gated out as "not worth a cache break".
 *
 * The gate compares **tokens to tokens**: `batch` is `batchRatio` × window
 * (tokens) and each candidate's `tokens` is its estimated token cost, so the
 * threshold is not silently loosened ~4× by a chars-vs-tokens unit mismatch
 * (that was the bug — `maskStale` always compared token estimates to the same
 * threshold).
 * @param {{ seq: number, tokens: number }[]} found - curateCandidates() `found`,
 *   each candidate sized in tokens by the caller's estimate.
 * @param {{ batch: number }} options - `batchRatio` × window (tokens; or the 8k fallback).
 * @returns {{ toDrop: { seq: number, tokens: number }[], gated: number[] }} - `gated` is the
 *   seqs kept out of the drop, in input order.
 */
export function gateCurate(found, { batch }) {
  const total = found.reduce((sum, c) => sum + c.tokens, 0)
  const batchCleared = total >= batch
  const toDrop = found.filter(c => batchCleared || c.tokens >= batch)
  const gated = found.filter(c => !batchCleared && c.tokens < batch).map(c => c.seq)
  return { toDrop, gated }
}
