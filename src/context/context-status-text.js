import { biggestVisible } from '../masking/stale-results.js'

export function renderContextStatus(value) {
  if (!value.available) {
    return 'Context usage isn\'t available on this profile (no token-meter service mounted).'
  }
  if (value.contextWindow === undefined) {
    return `~${value.usedTokens} tokens used so far this session; context-window size isn't `
      + 'known yet (no model request has completed yet).'
  }
  const note = value.estimated ? ' (estimated — no confirmed usage sample yet)' : ''
  const head = `~${value.usedTokens.toLocaleString()} / ${value.contextWindow.toLocaleString()} tokens `
    + `used (${value.percentUsed}%)${note}.`
  const action = contextStatusAction(value)
  const out = action ? `${head} ${action}` : head
  const compactions = value.compactions ? ` ${value.compactions} compaction${value.compactions === 1 ? '' : 's'} so far this session.` : ''
  return value.bigOutputs ? `${out}${compactions} ${value.bigOutputs}` : out + compactions
}

/** Names the biggest visible outputs so `curate` has ids to work with; '' when none are worth it. */
export function bigOutputsLine(session, mask) {
  if (mask === false) return undefined
  const top = biggestVisible(session, { minChars: mask.minChars, neverMask: mask.neverMask })
  if (top.length === 0) return undefined
  return `Biggest visible outputs (curate ids): ${top.map(t => `${t.id} ${t.name ?? 'tool'} ~${t.tokens.toLocaleString()} tok`).join('; ')}.`
}

/**
 * T3: turn the numbers into ONE concrete next step, so the model never has to
 * guess what the percentage means for it. Uses the plugin's own knobs
 * (`safePointRatio`) and, when there is no safe point, the shared-pool pressure
 * that the plugin already budgets against.
 * @returns a short "Next: …" sentence, or '' when nothing actionable is known.
 */
export function contextStatusAction(value) {
  const ratio = value.safePointRatio
  if (typeof ratio === 'number') {
    if (value.percentUsed >= ratio * 100) {
      return `Next: call compact_now — you are past the safe point (${value.percentUsed}% of window).`
    }
    return 'Next: you have room — finish the current step, then check again after a task boundary.'
  }
  if (value.poolTight) {
    const others = value.poolOthers && value.poolOthers > 1 ? ` (${value.poolOthers - 1} other chat${value.poolOthers - 1 > 1 ? 's' : ''} sharing the pool)` : ''
    return `Next: the shared KV pool is tight${others} — prefer curate on consumed outputs over growing context.`
  }
  return 'Next: you have room — finish the current step.'
}
