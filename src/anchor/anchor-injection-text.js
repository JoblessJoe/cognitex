import { parseAnchorSections, sectionBody, SEC_GOAL } from './anchor-sections.js'
import { oneLine } from './anchor-text.js'

/**
 * The attribution prefix every anchor injection carries. Exported so other
 * modules can recognize (and skip) our own injected text — e.g. the goal
 * survival check, which must not count an earlier anchor injection as
 * evidence that the goal survived a compaction (REVIEW-2026-12-16 B2).
 */
export const ANCHOR_NOTICE = '[task anchor — harness-injected system notice; NOT sent by the user]'

/**
 * The compact text injected into context. Kept short (~100-150 tokens) and
 * placed at the END of the message batch (U-curve: edges get attention).
 *
 * @param {string | null} fileText - current anchor file text.
 * @param {object} o
 * @param {'compaction' | 'periodic' | 'stall'} o.mode
 * @param {number} [o.stalledSteps] - for mode 'stall': steps since progress.
 * @param {number} [o.completed] - for mode 'stall': frozen completed count.
 */
export function renderAnchorInjection(fileText, { mode, stalledSteps, completed }) {
  const { sections } = parseAnchorSections(fileText ?? '')
  const goal = oneLine(sectionBody(sections, SEC_GOAL), 300)
  // Attribution first: weak session models read an unframed `[task anchor]`
  // user-role message as the human talking ("the user resent the same
  // message" — observed 2026-12-12, session b00037d3). Say who/what it is
  // before any content so it is never misattributed.
  const notice = ANCHOR_NOTICE
  if (mode === 'stall') {
    return `${notice} No plan progress for ${stalledSteps ?? '?'} steps (completed count frozen at ${completed ?? '?'}). `
      + `Goal: ${goal || '(see anchor file)'}. `
      + `Re-read the anchor. Either the plan is wrong (update it), the approach is not working (change it), or you should ask the user. Do not repeat failed actions.`
  }
  const lead = mode === 'compaction'
    ? `${notice} context was just compacted; this is the durable goal`
    : notice
  return `${lead}. Goal: ${goal || '(see anchor file)'}. `
    + `Continue with the next pending step; do not redo completed steps, and do not drift from the goal.`
}
