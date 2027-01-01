import { record } from '../infra/ledger.js'
import { queueNotice } from '../state/operator-notices.js'
import { corePolicy, headroomCappedTrigger } from './headroom.js'
import { scaledSummaryCap, scaledSummaryMaxTokens, tunedConfig } from './engine-tune.js'

const warnedHeadroom = new WeakMap() // compaction service -> Set<contextWindow>

/**
 * Tune and diagnose the live compaction engine (see engine-tune.js, headroom.js).
 *
 * `tuneEngine`: compaction-basic's 65,536-token headroom pulls its trigger down
 * to ~33-45% on 128k-class local models. Shrink it (and the summary cap) on the
 * live preset engine before its own pre-step check runs. An explicit
 * `summaryMaxTokens` still overrides both; by default the two budgets scale
 * independently (headroom ~5% = trigger fix, summary cap ~12% = output room,
 * measured summaries at 64k run p90 ~4.8k tokens).
 *
 * `diagnose`: only fires when the tune is off; warns once per (engine, window)
 * that compaction-basic's headroom caps its trigger.
 */
export function createEngineTuner({ config, settings, info, warn }) {
  function tuneEngine(compaction, window) {
    if (settings.summaryMaxTokens === false || !compaction) return
    const headroom = config.summaryMaxTokens ?? scaledSummaryMaxTokens(window)
    const cap = config.summaryMaxTokens ?? scaledSummaryCap(window)
    const next = tunedConfig(compaction.config, headroom, cap)
    if (next === undefined) return
    const changed = Object.keys(next).filter(k => JSON.stringify(next[k]) !== JSON.stringify(compaction.config?.[k]))
    record(null, 'engine-tune', {
      reason: 'headroom-and-summary-cap', contextWindow: window ?? null, headroom, cap,
      from: Object.fromEntries(changed.map(k => [k, compaction.config?.[k] ?? null])),
      to: Object.fromEntries(changed.map(k => [k, next[k]])),
    })
    compaction.config = next
    info(`cognitex: compaction headroom set to ${headroom} tokens, summary cap ${cap}`)
  }

  function diagnose(compaction, agent, contextWindow) {
    const seen = warnedHeadroom.get(compaction) ?? new Set()
    if (seen.has(contextWindow)) return
    seen.add(contextWindow)
    warnedHeadroom.set(compaction, seen)
    const policy = corePolicy(compaction.config, agent.session.requestHeader?.()?.config)
    const capped = policy && headroomCappedTrigger(contextWindow, policy)
    if (!capped) return
    const msg = `cognitex: compaction-basic will auto-compact at <=${capped.triggerPercent}% `
      + `(~${capped.triggerTokens} tokens) of this model's ${contextWindow}-token window, not `
      + `${policy.thresholdRatio * 100}%: its headroomTokens (${policy.headroomTokens}) is sized for `
      + `large hosted windows. Set headroomTokens: ${capped.suggestedHeadroom} on the preset's `
      + 'compaction-basic row, or leave cognitex\'s summaryMaxTokens on.'
    warn(msg)
    record(agent.session, 'diagnose', { reason: 'headroom-caps-trigger', contextWindow, triggerPercent: capped.triggerPercent, triggerTokens: capped.triggerTokens, suggestedHeadroom: capped.suggestedHeadroom })
    queueNotice(agent.session, msg)
  }

  return { tuneEngine, diagnose }
}
