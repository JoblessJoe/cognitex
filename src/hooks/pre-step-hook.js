import { compactAgent, compactionFor } from '../compaction/compact-agent.js'
import { overSafePointRatio } from '../compaction/safe-point.js'
import { atSafePoint, compactionGate } from '../compaction/safe-point-state.js'
import { SHARED_BACKSTOP_RATIO, withWindow } from '../context/shared-pool.js'
import { traceWrite } from '../debug/trace.js'
import { errData, noteStep, record } from '../infra/ledger.js'
import { installTerseSummarizer } from '../compaction/terse-summary.js'
import { queueNotice } from '../state/operator-notices.js'
import { pressureStateOf, usageOf } from '../state/pressure-state.js'

/** What triggered a compaction at this step. */
function compactionCauseOf({ safe, share }) {
  return safe ? 'safe-point' : share ? 'shared-pool-backstop' : 'hard-backstop'
}

/** Cheap per-step upkeep: canaries, engine tune + diagnosis, and retrying the terse-instruction install. Returns the compaction service and window. */
function stepHousekeeping(runtime, agent, step) {
  const { ctx, config } = runtime
  let compaction
  let contextWindow
  try {
    runtime.capCanary?.noteStep()
    runtime.capCanary?.check()
    compaction = compactionFor(ctx, agent)
    const projections = ctx.get('sessionProjections')
    contextWindow = projections ? pressureStateOf(projections, agent.session)?.contextWindow : undefined
    runtime.engine.tuneEngine(compaction, contextWindow)
    if (compaction && contextWindow) runtime.engine.diagnose(compaction, agent, contextWindow)
    // Retry the terse-instruction install until the llm service is mounted
    // (idempotent per service via the WeakMap in terse-summary.js; carries
    // the live enabled flag so a `terseSummary: false` remount sticks).
    installTerseSummarizer(ctx, config.terseSummary !== false)
    runtime.terseCanary.check()
  } catch (error) {
    const msg = `cognitex: pre-step housekeeping failed: ${error instanceof Error ? error.message : String(error)}`
    runtime.warn(msg)
    record(agent.session, 'error', errData('pre-step housekeeping', error, { step }))
    queueNotice(agent.session, msg)
  }
  return { compaction, contextWindow }
}

/** Debug trace (set COGNITEX_TRACE=/path/file.jsonl): one line per step with what this plugin sees. */
function traceStepState(runtime, agent, step, wasBoundary) {
  if (!process.env.COGNITEX_TRACE) return
  try {
    const u = usageOf(runtime.ctx, agent.session)
    traceWrite(agent.session, { step, used: u.usedTokens, pct: u.percentUsed, window: u.contextWindow, estimated: u.estimated, safePoint: wasBoundary, safeRatio: runtime.settings.safeRatio, hardRatio: runtime.settings.hardRatio })
  } catch (error) {
    record(agent.session, 'error', errData('COGNITEX_TRACE write', error))
  }
}

/** Anchor bookkeeping runs first (before any compaction): scaffold on the first step, refresh at a safe boundary, feed the stall tracker. */
function tickAnchor(runtime, agent, step, wasBoundary) {
  try {
    runtime.anchorHooks.tick(agent, step, wasBoundary)
  } catch (error) {
    const msg = `cognitex: anchor tick failed: ${error instanceof Error ? error.message : String(error)}`
    runtime.warn(msg)
    record(agent.session, 'error', errData('anchor tick', error, { step }))
    queueNotice(agent.session, msg)
  }
}

/** The ratio past which to compact at this step: the safe-point ratio at a safe point; else the shared-pool backstop; else the hard backstop. */
function compactionRatioFor(settings, { safe, share }) {
  if (safe) return settings.safeRatio
  if (share) return SHARED_BACKSTOP_RATIO
  return settings.hardRatio === false ? undefined : settings.hardRatio
}

/** Skip this compaction when the cooldown gate says it is too soon (or the last one freed too little); records why. */
function cooledDown(runtime, agent, { step, cause, ratio, percentBefore }) {
  if (runtime.config.compactionCooldown === false) return false
  const gate = compactionGate.check(agent.session.id, percentBefore, runtime.config.compactionCooldown ?? {})
  if (!gate.skip) return false
  record(agent.session, 'compaction', { reason: gate.reason, cause, ratio, step, compacted: false, percentUsed: percentBefore, sinceLastSteps: gate.sinceLast, lastGain: gate.lastGain })
  return true
}

/**
 * Safe point: compact past the ratio. On a shared KV pool also compact at
 * ANY step past the backstop ratio of this chat's share — core's own
 * trigger only knows the whole pool and would fire far too late.
 * Never throws: core's own pressure trigger is still the backstop.
 */
async function compactWhenOverRatio(runtime, { agent, step, signal, compaction, contextWindow, safe }) {
  const { ctx, settings, info } = runtime
  try {
    const share = await runtime.pool.poolShare(agent.session)
    const ratio = compactionRatioFor(settings, { safe, share })
    if (ratio === undefined) return
    const window = share?.contextWindow
    // On a shared pool, the reply/summary room comes out of this chat's window too.
    const budget = share ? Math.max(1, window - share.reserve) : undefined
    const usage = () => withWindow(usageOf(ctx, agent.session), budget)
    if (!overSafePointRatio(usage(), ratio)) return
    const percentBefore = usage().percentUsed ?? 0
    const cause = compactionCauseOf({ safe, share })
    if (cooledDown(runtime, agent, { step, cause, ratio, percentBefore })) return
    // Mask only here, at the compaction moment: the summary rewrites the
    // whole range anyway, so the marginal cache cost of masking is ~0.
    runtime.masker.maskStale(agent, window ?? contextWindow, true)
    if (!overSafePointRatio(usage(), ratio)) {
      record(agent.session, 'compaction', { reason: 'averted-by-masking', cause, ratio, step, compacted: false, tokensAfter: usage().usedTokens ?? null })
      return
    }
    if (share) info(`cognitex: shared KV pool ${share.pool}, ${share.others} other running chat(s) hold ~${share.othersTokens} tokens; compacting against ${budget}`)
    traceWrite(agent.session, { event: 'cognitex-compaction', step, safe, ratio, used: usage().usedTokens })
    info(`cognitex: safe-point compaction (${safe ? 'safe point' : share ? 'shared-pool backstop' : 'hard backstop'}, ratio ${ratio})`)
    const result = await compactAgent(ctx, compaction, agent, signal, budget, cause)
    if (result?.compacted) {
      runtime.anchorHooks.compacted(agent)
      compactionGate.done(agent.session.id, Math.max(0, (percentBefore - (usage().percentUsed ?? percentBefore)) / 100))
    }
  } catch (error) {
    compactionGate.failed(agent.session.id)
    const msg = `cognitex: safe-point compaction failed: ${error instanceof Error ? error.message : String(error)}`
    runtime.warn(msg)
    record(agent.session, 'error', errData('safe-point compaction', error, { step }))
    queueNotice(agent.session, msg)
  }
}

/**
 * Per-step work, registered with `prepend`: everything here must land before
 * compaction-basic's own pre-step pressure check, so that check sees the tuned
 * config and the masked history (same ordering trick as dsh-compaction-policy).
 */
export function registerPreStep(runtime) {
  runtime.ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
    if (!agent || signal?.aborted) return next()
    runtime.steppingSession = agent.session // canaries queue their notices onto this chat
    noteStep(agent.session, step)
    const { compaction, contextWindow } = stepHousekeeping(runtime, agent, step)
    const wasBoundary = atSafePoint.has(agent)
    traceStepState(runtime, agent, step, wasBoundary)
    tickAnchor(runtime, agent, step, wasBoundary)
    const safe = runtime.settings.safeRatio !== false && atSafePoint.has(agent)
    atSafePoint.delete(agent)
    compactionGate.tick(agent.session.id)
    if (!compaction) return next()
    await compactWhenOverRatio(runtime, { agent, step, signal, compaction, contextWindow, safe })
    return next()
  }, { prepend: true })
}
