import { freezeMessage } from '@deepseek-ai/dsh-llm'
import { record, stepOf } from '../infra/ledger.js'
import { absorbUsageDrop } from '../anchor/anchor-state.js'
import { usageOf } from '../state/pressure-state.js'
import { pruneRecallLog, recallLog, recallLogEntries, saveRecallLogSnapshotThrottled } from '../state/recall-log.js'
import { ADAPTIVE_YOUNG_STEPS, adaptiveMasking } from './adaptive.js'
import { isMasked } from './mask-markers.js'
import { maskResults } from './mask-results.js'
import { staleToolResults } from './stale-results.js'
import { DEFAULT_READ_TOOLS, DEFAULT_WRITE_TOOLS } from './tool-names.js'
import { supersededReads } from './superseded-reads.js'
import { toolCallsById, toolNameForCalls } from './tool-calls.js'
import { FALLBACK_BATCH_TOKENS, NOTHING_MASKED, isMaskingOff, sumOf } from './masking-shared.js'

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

/**
 * Mask stale tool output. With `force`, mask whatever is stale; otherwise
 * only once it adds up to `batchRatio` of the window, so the prompt cache
 * is invalidated rarely.
 */
export function maskStaleOutput(runtime, selfCheck, agent, contextWindow, force) {
  const { ctx, settings, info } = runtime
  const { mask, adaptive } = settings
  if (isMaskingOff(mask, selfCheck)) return NOTHING_MASKED()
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
