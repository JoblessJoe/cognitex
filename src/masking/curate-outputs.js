import { freezeMessage } from '@deepseek-ai/dsh-llm'
import { record } from '../infra/ledger.js'
import { absorbUsageDrop } from '../anchor/anchor-state.js'
import { pressureStateOf, usageOf } from '../state/pressure-state.js'
import { logCuratedMasks, recallLog, saveRecallLogSnapshotThrottled } from '../state/recall-log.js'
import { CURATE_MAX_IDS, splitCurateIds } from './curate-ids.js'
import { curateCandidates, gateCurate } from './curate-candidates.js'
import { maskResults } from './mask-results.js'
import { textChars } from './mask-markers.js'
import { FALLBACK_BATCH_TOKENS, isMaskingOff, sumOf } from './masking-shared.js'

/** Token estimate for one message: the token meter when mounted, else ~4 chars/token. */
function tokenEstimatorFor(meter) {
  return typeof meter?.estimateMessage === 'function'
    ? m => meter.estimateMessage(m)
    : m => Math.ceil(textChars(m?.content) / 4)
}

/** The ids a `curate` call may drop: capped per call, sized in tokens, and gated on the batch threshold so a few small drops can't thrash the prefix cache. */
function selectCurateDrops(ctx, session, args, mask, estimate) {
  // Cap the ids processed per call (see splitCurateIds): an oversized batch
  // is almost always a misread of the markers and would free a large span in
  // one cache break. The overflow is reported, not silently dropped.
  const { ids, overflow } = splitCurateIds(args?.ids)
  const skipped = overflow.map(id => ({ id: String(id), reason: `over the per-call limit of ${CURATE_MAX_IDS}; call curate again with the remaining ids` }))
  const { found, skipped: skippedFound } = curateCandidates(session, ids, { minChars: mask.minChars })
  skipped.push(...skippedFound)

  // Batch gate: only pay a cache break when what we free is worth it. The
  // gate is a TOKEN comparison (batch = batchRatio × window, in tokens), so
  // size each candidate in tokens with the same estimate maskStale uses —
  // comparing raw chars against a token threshold was ~4× too loose.
  const sized = found.map(c => ({ ...c, tokens: estimate(c.message) }))
  const curateProjections = ctx.get('sessionProjections')
  const contextWindow = curateProjections ? pressureStateOf(curateProjections, session)?.contextWindow : undefined
  const batch = contextWindow ? contextWindow * mask.batchRatio : FALLBACK_BATCH_TOKENS
  const { toDrop, gated } = gateCurate(sized, { batch })
  for (const seq of gated) {
    skipped.push({ id: String(seq), reason: 'below the batch gate: not worth a cache break' })
  }
  return { toDrop, skipped }
}

/**
 * Model-callable mid-task drop (the `curate` tool). The model names the
 * recall ids it has finished with; each is gated on size (`minChars`) and
 * batch (`batchRatio` × window) so a handful of small drops can't thrash
 * the prefix cache, then hidden through the same machinery safe-point
 * masking uses. This is a deliberate cache break — only worth it when the
 * freed tokens clearly exceed the re-prefill cost.
 * @returns {{ dropped: number, skipped: { id: string, reason: string }[], tokensSaved: number, recallIds: string[] }}
 */
export function curateOutputs(runtime, selfCheck, agent, args) {
  const { ctx, settings, info } = runtime
  const { mask } = settings
  const requested = Array.isArray(args?.ids) ? args.ids.length : 0
  if (isMaskingOff(mask, selfCheck)) {
    record(agent.session, 'curate', { reason: 'masking-disabled', requested })
    return {
      dropped: 0,
      skipped: (Array.isArray(args?.ids) ? args.ids : []).map(id => ({ id: String(id), reason: 'masking is disabled (mask: false)' })),
      tokensSaved: 0,
      recallIds: [],
    }
  }
  const session = agent.session
  const estimate = tokenEstimatorFor(ctx.get('tokenMeter'))
  const { toDrop, skipped } = selectCurateDrops(ctx, session, args, mask, estimate)

  const result = toDrop.length === 0
    ? { masked: 0, tokensSaved: 0, items: [] }
    : maskResults(session, toDrop, { previewChars: mask.previewChars, estimate, freeze: freezeMessage })
  selfCheck.check(session, result)
  record(session, 'curate', {
    reason: 'curate', outcome: result.masked > 0 ? 'dropped' : 'nothing-dropped', requested,
    count: result.masked, tokensBefore: sumOf(result.items, 'tokensBefore'), tokensAfter: sumOf(result.items, 'tokensAfter'),
    skipped, items: result.items,
  })
  if (result.masked > 0) {
    absorbUsageDrop(agent, usageOf(ctx, session).percentUsed)
    // Log what we hid so the adaptive policy sees hand-curated classes too —
    // curate fires exactly when the model judges output consumed, the
    // strongest "safe to mask" signal there is (REVIEW-2026-12-16 B4).
    logCuratedMasks(recallLog, session, toDrop)
    // Hand-curated drops are worth a snapshot regardless of throttle (F2).
    saveRecallLogSnapshotThrottled(true)
    info(`cognitex: curate hid ${result.masked} tool output(s) (~${result.tokensSaved} tokens); recall_output brings them back`)
  }
  return {
    dropped: result.masked,
    skipped,
    tokensSaved: result.tokensSaved,
    recallIds: toDrop.map(c => String(c.seq)),
  }
}
