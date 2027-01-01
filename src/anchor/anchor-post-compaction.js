import { liveRecallIds } from '../masking/mask-markers.js'
import { compactionAnchorText } from '../compaction/rehydration.js'
import { record } from '../infra/ledger.js'
import { queueNotice } from '../state/operator-notices.js'
import { usageOf } from '../state/pressure-state.js'
import { readAnchorFile } from './anchor-file-io.js'
import { anchorPathFor } from './anchor-paths.js'
import { anchorState } from './anchor-state.js'
import { checkSurvival } from './anchor-survival.js'

/**
 * Verify the checkpoint actually kept the goal (and the recall ids we told the
 * model to remember); a small summarizer paraphrasing them away is the exact
 * failure this whole anchor exists for. The re-inject that follows IS the
 * recovery: the anchor rides along whatever the verdict.
 */
function reportSurvival(runtime, session, state, liveIds) {
  const survival = checkSurvival({ session, fragment: state.goalFragment, liveIds })
  // Telemetry (F8): ONE verdict line per compaction (the summary-size
  // line is logged by the compaction/end listener). COGNITEX_TRACE
  // raises the level so verdicts become visible without tracing.
  const kept = `${liveIds.length - survival.idsLost.length}/${liveIds.length}`
  record(session, 'anchor-survival', { reason: survival.ok ? 'survived' : 'FAILED', goalLost: survival.goalLost === true, idsLost: survival.idsLost, liveIds: liveIds.length })
  if (survival.ok) runtime.info(`cognitex: compaction survived — goal kept, ${kept} recall ids still named in the summary`)
  else {
    const msg = `cognitex: compaction summary check FAILED — goal ${survival.goalLost ? 'LOST' : 'kept'}, ${kept} recall ids still named in the summary`
    runtime.warn(msg)
    queueNotice(session, msg)
  }
  if (survival.idsLost.length > 0) {
    const msg = `cognitex: recall ids no longer named by the summary: ${survival.idsLost.join(', ')} (still recallable via recall_output; the anchor injection below re-lists them)`
    runtime.warn(msg)
    queueNotice(session, msg)
  }
}

/**
 * What to inject this step, or null. Priority: post-compaction (the
 * checkpoint is exactly where the goal gets paraphrased away) > stall >
 * periodic. Compaction is detected structurally (the `compaction/end` event
 * sets `compactedFlag`); stall and periodic anchors ride on tool results
 * instead (see register-anchor-hooks.js), not on a mid-turn user message.
 * @returns {(agent: any, step: number) => string | null}
 */
export function createPostCompactionInjection(runtime) {
  const { ctx, settings } = runtime
  return (agent, step) => {
    const st = anchorState.get(agent)
    if (!st) return null
    const path = anchorPathFor(settings.anchor, agent)
    const file = readAnchorFile(path)
    if (file === null) return null
    const usage = usageOf(ctx, agent.session)
    const percent = usage?.percentUsed
    // Structural signal only (compaction/end via session/event sets compactedFlag). A usage drop alone is NOT a
    // compaction: masking, curate and core compaction/prune all lower usage without a summary.
    const dropped = false
    if (typeof percent === 'number') st.lastPercent = percent
    const compacted = st.compactedFlag || dropped
    st.compactedFlag = false
    if (!compacted) return null
    const liveIds = liveRecallIds(agent.session, { max: 20 })
    reportSurvival(runtime, agent.session, st, liveIds)
    st.lastInjectStep = step
    return compactionAnchorText(file, liveIds)
  }
}
