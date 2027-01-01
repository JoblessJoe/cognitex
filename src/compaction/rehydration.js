import { renderAnchorInjection } from '../anchor/anchor-injection-text.js'

/**
 * T4: the one-line rehydration hint appended to a successful compact_now
 * result. Lists the recall ids still live so the model knows what it can get
 * back; "nothing masked yet" when there are none.
 * @param {string[]|undefined} recallIds - live recall ids (oldest first, ≤20).
 */
export function rehydrationHint(recallIds) {
  if (!Array.isArray(recallIds) || recallIds.length === 0) {
    return 'Nothing masked yet — no recall ids available.'
  }
  return `Recall ids still available via recall_output (oldest first): ${recallIds.join(', ')}.`
}

/** The anchor text re-injected after a compaction, followed by the rehydration hint when recall ids are live. */
export function compactionAnchorText(file, recallIds) {
  const base = renderAnchorInjection(file, { mode: 'compaction' })
  return recallIds.length ? `${base} ${rehydrationHint(recallIds)}` : base
}
