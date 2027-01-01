/** Opening of the stale-output marker. */
export const MASK_TAG = '[cognitex: older tool output hidden'
/** Present in every marker this plugin writes; how a hidden result is recognised. */
export const RECALL_HINT = 'Call recall_output with id "'

/** Text characters across a tool result's content blocks. */
export function textChars(blocks) {
  let chars = 0
  for (const block of blocks ?? []) {
    if (block?.type === 'text' && typeof block.text === 'string') chars += block.text.length
  }
  return chars
}

/**
 * Legacy structural marker. dsh requires tool results to keep their
 * `{kind:'tool', callId}` source, so new replacements can NOT carry this; masked
 * results are recognised by the text marker below. Kept for old sessions/tests.
 */
export const MASK_SOURCE = { kind: 'cognitex' }

const MARKER_RE = /\[(?:smart-compaction|cognitex): [^\]]*Call recall_output with id "\d+"/

/** Whether blocks carry marker TEXT. Text alone is forgeable: use `isMasked(blocks, event, session)`. */
export function hasMarkerText(blocks) {
  return (blocks ?? []).some(b => b?.type === 'text' && typeof b.text === 'string' && MARKER_RE.test(b.text))
}

/**
 * Structural check: the event is a replacement (its single `sourceEventSeqs`
 * entry is an EARLIER tool/result) AND its text carries the marker. Tool
 * output that merely quotes a marker has no such source link, so it stays
 * visible and maskable (B2/S4). Old sessions used the same prune protocol, so
 * they pass too; the legacy `source: cognitex` message tag is still accepted.
 * Without an event/session only the legacy tag applies, never text alone.
 * @param {any[]} blocks @param {any} [event] @param {any} [session]
 */
export function isMasked(blocks, event, session) {
  if (event?.data?.message?.source?.kind === 'cognitex') return true
  if (event === undefined || session === undefined) return false
  const src = event.sourceEventSeqs
  if (!Array.isArray(src) || src.length !== 1 || !(src[0] < event.seq)) return false
  if (session.eventAt(src[0])?.type !== 'tool/result') return false
  return hasMarkerText(blocks)
}

/** `isMasked` for a derived message plus its event. */
export function isMaskedMessage(message, event, session) {
  if (message?.source?.kind === 'cognitex') return true
  return isMasked(message?.content, event, session)
}

/**
 * T4: the recall ids still live on the surface — the ids cited by markers on
 * genuine replacement results (structural check, see `isMasked`). Oldest
 * first, capped at `max`.
 * @param {any} session - `{ surface: { nodes }, eventAt(seq), deriveEventMessage(event) }`.
 * @param {{ max?: number }} [options]
 * @returns {string[]} recall ids (original seqs) as strings.
 */
export function liveRecallIds(session, { max = 10 } = {}) {
  const ids = []
  const seen = new Set()
  // Line-start anchored: a prose quote of the phrase does not match (B11).
  const markerRe = /^\[(?:smart-compaction|cognitex): [^\]]*Call recall_output with id "(\d+)"/m
  for (const nodeSeq of session.surface.nodes) {
    const event = session.eventAt(nodeSeq)
    if (event?.type !== 'tool/result') continue
    const message = session.deriveEventMessage(event)
    if (!message || !Array.isArray(message.content) || !isMaskedMessage(message, event, session)) continue
    for (const block of message.content) {
      if (block?.type !== 'text' || typeof block.text !== 'string') continue
      const match = markerRe.exec(block.text)
      if (!match || seen.has(match[1])) continue
      seen.add(match[1])
      ids.push(match[1])
      if (ids.length >= max) return ids
    }
  }
  return ids
}

/** The stale-output marker for the result at `seq`. */
export function staleMarker(text, seq) {
  return `${MASK_TAG} to save context (${text.length.toLocaleString('en-US')} chars). `
    + `${RECALL_HINT}${seq}" to get the full original back.]`
}

/** The marker for an outdated file read at `seq`. */
export function outdatedReadMarker({ path, range, reason }, seq) {
  const lines = range ? ` lines ${range.first}-${range.last}` : ''
  const why = reason === 'rewritten'
    ? 'the file was rewritten later, so this copy is outdated'
    : 'a newer read of the same lines comes later'
  return `[cognitex: old read of ${path}${lines} hidden: ${why}. `
    + `${RECALL_HINT}${seq}" only if you need this exact old copy.]`
}

