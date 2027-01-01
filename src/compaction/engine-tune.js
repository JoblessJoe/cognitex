/**
 * Fixes the "compacts at ~33%" bug on small-window models (see headroom.js
 * for the formula). compaction-basic reserves `headroomTokens` (65,536) on
 * top of the output cap, and its summary cap `maxTokens` defaults to that
 * same 65,536. Shrinking both to `summaryMaxTokens` puts the trigger back
 * near `thresholdRatio` and keeps the summary call inside the window,
 * because the headroom still covers the summary's own output.
 *
 * The engine's config is a frozen snapshot, so the reference is replaced,
 * not mutated (same technique as `dsh-compaction-threshold`). Values the user
 * set lower on purpose are kept. Pure; engine-tuning.js applies it to the live
 * preset engine on `agent/pre-step`.
 */

export const DEFAULT_SUMMARY_MAX_TOKENS = 16_384

/**
 * Default headroom/summary cap for a window: ~5% of it in 1k steps, floor 4096
 * (compaction-basic's own small-window example), cap 16384. A flat 16384 put the
 * trigger at ~50% of a 64k window once the 16k reply reserve is counted.
 * @param {number | undefined} contextWindow
 */
export function scaledSummaryMaxTokens(contextWindow) {
  if (!(contextWindow > 0)) return DEFAULT_SUMMARY_MAX_TOKENS
  return Math.min(DEFAULT_SUMMARY_MAX_TOKENS, Math.max(4096, Math.floor((contextWindow * 0.05) / 1024) * 1024))
}

/**
 * Summary OUTPUT budget, decoupled from the headroom (2026-12-11). Measured on
 * 64k `project` runs: successful summaries ran median 3291 / p90 4832 / max
 * 5301 tokens (chars/4 estimate) — the ~5% headroom scaling (4096 at 64k)
 * truncated legitimate content. ~12% of the window, floor 4096, cap 16384,
 * covers p90 with margin at 60k+ while still leaving room inside the window.
 * Note: since the 2026-12-11 decoupling the summary OUTPUT cap can exceed the
 * headroom — core's config.ts:76 only defaults `maxTokens` to `headroomTokens`,
 * an explicit value wins — so at 64k this sets headroom 4096 but cap 7680. The
 * trigger reserves the headroom; the summary call itself may use up to the cap.
 * Below 60k the result floors at 4096; sub-60k windows are stress territory,
 * not an optimization target.
 * @param {number | undefined} contextWindow
 */
export function scaledSummaryCap(contextWindow) {
  if (!(contextWindow > 0)) return DEFAULT_SUMMARY_MAX_TOKENS
  return Math.min(DEFAULT_SUMMARY_MAX_TOKENS, Math.max(4096, Math.floor((contextWindow * 0.12) / 1024) * 1024))
}

/**
 * @param {any} config - the engine's current resolved config.
 * @param {number} summaryMaxTokens - headroom budget (trigger fix).
 * @param {number} [summaryCap] - summary output budget; defaults to the headroom.
 * @returns {object | undefined} the replacement config, or undefined when nothing changes.
 */
export function tunedConfig(config, summaryMaxTokens, summaryCap = summaryMaxTokens) {
  if (config === null || typeof config !== 'object') return undefined
  const { headroomTokens, maxTokens } = config
  if (typeof headroomTokens !== 'number' || typeof maxTokens !== 'number') return undefined
  const nextHeadroom = Math.min(headroomTokens, summaryMaxTokens)
  const nextMax = Math.min(maxTokens, summaryCap)
  if (nextHeadroom === headroomTokens && nextMax === maxTokens) return undefined
  return { ...config, headroomTokens: nextHeadroom, maxTokens: nextMax }
}
