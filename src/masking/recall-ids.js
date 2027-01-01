import { originalToolResult } from './recall.js'
import { isMaskedMessage } from './mask-markers.js'

/**
 * The tool-result event `seq` currently lives on as, if any: either the seq
 * itself (unmasked, directly on the surface) or the replacement that stands
 * in for it (masked). Walks each surface tool result's `sourceEventSeqs` chain
 * back, the same way recall does, so a masked id still resolves to the live
 * message — the one the model actually sees.
 * @param {any} session - `{ surface: { nodes }, eventAt(seq) }`.
 * @param {number} seq
 */
export function currentSurfaceResult(session, seq) {
  const nodes = session.surface.nodes
  if (nodes.includes(seq)) return session.eventAt(seq)
  for (const nodeSeq of nodes) {
    let cur = session.eventAt(nodeSeq)
    for (let hops = 0; hops < 32 && cur?.type === 'tool/result'; hops += 1) {
      if (cur.seq === seq) return session.eventAt(nodeSeq)
      const sources = cur.sourceEventSeqs
      if (!Array.isArray(sources) || sources.length !== 1) break
      cur = session.eventAt(sources[0])
    }
  }
  return undefined
}

/**
 * Whether a recall id still names a real tool result in the append-only log —
 * i.e. whether `recall_output` could restore it. Resolves the id the way
 * recall does: `originalToolResult` walks the `sourceEventSeqs` chain back
 * through every replacement to the first original, so an id from an OLDER
 * marker (masked, then replaced/compacted again) still resolves as long as its
 * original is in the log — even when it is no longer live on the surface.
 * This is what `curateCandidates` uses to tell "the id is valid but not on the
 * surface right now" (skip with a reason) apart from "the id is truly gone"
 * (unknown id).
 * @param {any} session - `{ eventAt(seq) }`.
 * @param {number} seq
 */
export function resolveRecallId(session, seq) {
  return originalToolResult(session, seq) !== undefined
}

/**
 * The recall id of the masked result for tool call `callId`, or undefined when
 * that call's output is still visible (or unknown). Walks each surface
 * result's `sourceEventSeqs` chain back to the original, like recall does.
 * @param {any} session - `{ surface: { nodes }, eventAt(seq), deriveEventMessage(event) }`.
 */
export function maskedRecallIdForCall(session, callId) {
  if (callId === undefined) return undefined
  for (const nodeSeq of session.surface.nodes) {
    const node = session.eventAt(nodeSeq)
    if (node?.type !== 'tool/result') continue
    const nodeMessage = session.deriveEventMessage(node)
    if (!isMaskedMessage(nodeMessage)) continue
    let cur = node
    for (let hops = 0; hops < 32 && cur?.type === 'tool/result'; hops += 1) {
      const m = session.deriveEventMessage(cur)
      if ((m?.toolCallId ?? m?.source?.callId) === callId) {
        const id = /Call recall_output with id "(\d+)"/.exec(textOf(nodeMessage))
        return id ? id[1] : String(cur.seq)
      }
      const sources = cur.sourceEventSeqs
      if (!Array.isArray(sources) || sources.length !== 1) break
      cur = session.eventAt(sources[0])
    }
  }
  return undefined
}

function textOf(message) {
  return (message?.content ?? []).filter(b => b?.type === 'text').map(b => b.text).join('\n')
}
