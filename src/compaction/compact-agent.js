import { toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import { selectCompactableRange } from './select-range.js'
import { compactRange } from './compact-range.js'
import { errData, record } from '../infra/ledger.js'
import { pressureStateOf, usageOf } from '../state/pressure-state.js'
import { queueNotice } from '../state/operator-notices.js'

/**
 * Compact the largest safe span of `agent`'s history. Shared by the
 * `compact_now` tool and the automatic safe-point trigger.
 * @returns {Promise<{ compacted: false } | { compacted: true, shadowedCount: number, shadowedTokenCount: number }>}
 */
export async function compactAgent(ctx, compaction, agent, signal, window, cause = 'unknown') {
  const session = agent.session
  const usedBefore = usageOf(ctx, session).usedTokens ?? null
  const range = selectCompactableRange(session, toolPairingBalancedBefore, retainFor(ctx, compaction, session, window))
  if (range === null) {
    record(session, 'compaction', { reason: 'no-compactable-range', cause, tokensBefore: usedBefore, compacted: false })
    return { compacted: false }
  }
  try {
    const result = await compactRange(compaction, agent, range, signal)
    record(session, 'compaction', {
      reason: result.compacted ? 'compacted' : 'nothing-compacted', cause, compacted: result.compacted === true,
      tokensBefore: usedBefore, tokensAfter: usageOf(ctx, session).usedTokens ?? null,
      range, shadowedCount: result.shadowedCount ?? null, shadowedTokenCount: result.shadowedTokenCount ?? null,
    })
    return result
  } catch (error) {
    record(session, 'error', errData('compactAgent', error, { cause, range }))
    throw error
  }
}

/**
 * The compaction service `agent` runs with. Simple profiles mount it on the
 * host plane next to this plugin; dsh-web-app presets mount a private one
 * inside an isolated group, reachable only through the preset registry.
 */
export function compactionFor(ctx, agent) {
  return ctx.get('compaction') ?? ctx.get('agentPresets')?.serviceFor(agent, 'compaction')
}

/**
 * Verbatim tail to keep when compacting: the engine's own `retainRatio` (core
 * default 0.16) of the window, priced by the token meter, like core's own
 * selection. Empty (= keep only the last node) when anything is unknown.
 * `window` overrides the reported window (a chat's share of a shared pool).
 */
function retainFor(ctx, compaction, session, sharedWindow) {
  const log = reason => {
    const msg = `cognitex: retainFor fell back to keep-last-node (${reason}); compaction will be more aggressive than retainRatio suggests`
    const logger = ctx.logger?.warn ?? console.warn
    logger.call(ctx.logger ?? console, msg)
    record(session, 'compaction-fallback', { reason: 'retain-keep-last-node', detail: reason })
    queueNotice(session, msg)
  }
  try {
    const meter = ctx.get('tokenMeter')
    const projections = ctx.get('sessionProjections')
    const window = sharedWindow ?? (projections ? pressureStateOf(projections, session)?.contextWindow : undefined)
    if (!meter || !window) {
      log(!meter ? 'token meter unavailable' : 'context window unknown')
      return {}
    }
    const ratio = typeof compaction?.config?.retainRatio === 'number' ? compaction.config.retainRatio : 0.16
    const retainTokens = typeof compaction?.config?.retainTokens === 'number'
      ? compaction.config.retainTokens
      : Math.floor(window * ratio)
    return { nodes: meter.measure(session).nodes, retainTokens }
  } catch (err) {
    record(session, 'error', errData('retainFor measurement', err))
    log(`measurement failed: ${err?.message ?? err}`)
    return {}
  }
}
