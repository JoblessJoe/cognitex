import { freezeMessage } from '@deepseek-ai/dsh-llm'
import { stepOf, record } from '../infra/ledger.js'
import { absorbUsageDrop } from '../anchor/anchor-state.js'
import { pressureStateOf, usageOf } from '../state/pressure-state.js'
import { logCuratedMasks, pruneRecallLog, recallLog, recallLogEntries, saveRecallLogSnapshotThrottled } from '../state/recall-log.js'
import { ADAPTIVE_YOUNG_STEPS, adaptiveMasking } from './adaptive.js'
import { CURATE_MAX_IDS, splitCurateIds } from './curate-ids.js'
import { curateCandidates, gateCurate, isMasked, maskResults, staleToolResults, textChars } from './mask.js'
import { createMaskSelfCheck } from './mask-self-check.js'
import { DEFAULT_READ_TOOLS, DEFAULT_WRITE_TOOLS, supersededReads, toolCallsById, toolNameForCalls } from './reads.js'

const NOTHING_MASKED = () => ({ masked: 0, tokensSaved: 0 })
/** Batch size in tokens when the window is unknown. */
const FALLBACK_BATCH_TOKENS = 8192

/** Sum of `key` over `rows`. */
function sumOf(rows, key) {
  return rows.reduce((total, row) => total + (row[key] ?? 0), 0)
}

/** Turn a per-class afterSteps multiplier into concrete per-class thresholds. */
function afterStepsByNameFor(base, multiplier) {
  const out = {}
  for (const [name, mult] of Object.entries(multiplier)) out[name] = base * mult
  return out
}

/** `provider/model` of the session's current route, or undefined. */
function modelOf(session) {
  const route = session.requestContext?.()
  return route?.provider && route?.model ? `${route.provider}/${route.model}` : undefined
}

/** T6: fold the recall log into the fixed heuristic: per-class thresholds learned from what the model asked for back. */
function adaptivePolicyFor(session, mask, adaptive) {
  const model = modelOf(session)
  const currentStep = stepOf(session)
  const adaptiveParams = adaptive.enabled
    ? adaptiveMasking(recallLogEntries(recallLog), { minSamples: adaptive.minSamples, currentStep, model })
    : { afterStepsMultiplier: {}, weightBonus: {} }
  const policy = { adaptive: adaptive.enabled, minSamples: adaptive.minSamples, youngSteps: ADAPTIVE_YOUNG_STEPS, afterSteps: mask.afterSteps, afterStepsMultiplier: adaptiveParams.afterStepsMultiplier, weightBonus: adaptiveParams.weightBonus, model: model ?? null }
  return { adaptiveParams, policy, model, currentStep }
}

/** Stale tool results plus outdated file reads, oldest first (an outdated read keeps its clearer "outdated" marker even if it is also old). */
function findMaskCandidates(session, mask, adaptiveParams) {
  const staleOptions = {
    ...mask,
    weightBonus: adaptiveParams.weightBonus,
    afterStepsByName: afterStepsByNameFor(mask.afterSteps, adaptiveParams.afterStepsMultiplier),
  }
  const stale = staleToolResults(session, staleOptions)
  const outdated = mask.dedupeReads === false
    ? []
    : supersededReads(session, { minChars: mask.dedupeMinChars, readTools: mask.readTools ?? DEFAULT_READ_TOOLS, writeTools: mask.writeTools ?? DEFAULT_WRITE_TOOLS, isMasked, cwd: session.cwd ?? session.header?.cwd })
  const bySeq = new Map(stale.map(c => [c.seq, c]))
  for (const c of outdated) bySeq.set(c.seq, c)
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}

/** Ledger lines for a masking batch: one for stale output, one for outdated reads. */
function recordMaskBatch(session, result, { force, policy }) {
  const outdatedItems = result.items.filter(i => i.outdated)
  const staleItems = result.items.filter(i => !i.outdated)
  const trigger = force ? 'forced-at-compaction' : 'stale-batch'
  const describe = items => ({ trigger, ...policy, count: items.length, tokensBefore: sumOf(items, 'tokensBefore'), tokensAfter: sumOf(items, 'tokensAfter'), items })
  if (staleItems.length > 0) record(session, 'mask', { reason: 'stale', ...describe(staleItems) })
  if (outdatedItems.length > 0) record(session, 'outdated-read', { reason: 'outdated-read', ...describe(outdatedItems) })
}

/**
 * T6: remember what we just hid (name + recall count) so the policy can
 * learn from whether the model asks for it back. Stale candidates carry
 * .name, but outdated reads don't — build the call map once so the
 * fallback doesn't re-scan the surface per candidate (O(n²) → O(n)).
 */
function rememberMaskedCandidates(session, candidates, { currentStep, model }) {
  const calls = toolCallsById(session)
  for (const c of candidates) {
    const name = c.name ?? toolNameForCalls(calls, c.message)
    // `session` binds the row to the masking session: seqs are small ints
    // and every session has its own seq 42, so a recall of an id this
    // session never masked must not bump another session's count
    // (2026-12-27 review).
    if (name !== undefined) recallLog.set(c.seq, { name, count: 0, masked: true, ...(currentStep !== undefined ? { step: currentStep } : {}), ...(model ? { model } : {}), ...(session.id ? { session: session.id } : {}) })
  }
  pruneRecallLog(recallLog)
}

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
 * Masking of old tool output: the automatic batch at compaction time
 * (`maskStale`) and the model-callable mid-task drop (`curate`).
 */
export function createOutputMasker(runtime) {
  const { ctx, settings, info } = runtime
  const { mask, adaptive } = settings
  const selfCheck = createMaskSelfCheck()
  const maskingOff = () => mask === false || selfCheck.isBroken()

  /**
   * Mask stale tool output. With `force`, mask whatever is stale; otherwise
   * only once it adds up to `batchRatio` of the window, so the prompt cache
   * is invalidated rarely.
   */
  function maskStale(agent, contextWindow, force) {
    if (maskingOff()) return NOTHING_MASKED()
    const meter = ctx.get('tokenMeter')
    if (typeof meter?.estimateMessage !== 'function') return NOTHING_MASKED()
    const session = agent.session
    const { adaptiveParams, policy, model, currentStep } = adaptivePolicyFor(session, mask, adaptive)
    const candidates = findMaskCandidates(session, mask, adaptiveParams)
    if (candidates.length === 0) return NOTHING_MASKED()
    if (!force) {
      const staleTokens = candidates.reduce((sum, c) => sum + meter.estimateMessage(c.message), 0)
      const batch = contextWindow ? contextWindow * mask.batchRatio : FALLBACK_BATCH_TOKENS
      if (staleTokens < batch) return NOTHING_MASKED()
    }
    const result = maskResults(session, candidates, {
      previewChars: mask.previewChars,
      estimate: m => meter.estimateMessage(m),
      freeze: freezeMessage,
    })
    selfCheck.check(session, result)
    if (result.masked > 0) {
      absorbUsageDrop(agent, usageOf(ctx, session).percentUsed)
      recordMaskBatch(session, result, { force, policy })
      rememberMaskedCandidates(session, candidates, { currentStep, model })
      // A masking batch is rare and worth a snapshot regardless of throttle (F2).
      saveRecallLogSnapshotThrottled(true)
      info(`cognitex: hid ${result.masked} old tool outputs (~${result.tokensSaved} tokens); recall_output brings them back`)
    }
    return result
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
  function curate(agent, args) {
    const requested = Array.isArray(args?.ids) ? args.ids.length : 0
    if (maskingOff()) {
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

  return { maskStale, curate }
}
