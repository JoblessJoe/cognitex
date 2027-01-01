import { snapshot } from '../config/config-schema.js'
import { registerPluginBody } from './register-plugin-body.js'
import { registerUpdateHost } from 'dsh-update-kit/host'

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{
 *   safePointRatio?: number | false,
 *   hardRatio?: number | false,
 *   summaryMaxTokens?: number | false,
 *   mask?: false | Partial<typeof MASK_DEFAULTS>,
 *   maxOutputTokens?: number | false,
 *   bashMaxChars?: number | false,
 *   bashCap?: 'head-tail' | 'errors',
 *   bashCapPatterns?: string | RegExp,
 *   adaptive?: boolean | { minSamples?: number },
 *   summaryHints?: boolean | string,
 *   nudge?: false | { threshold?: number, within?: number, step?: number },
 *   prompt?: object,
 * }} [config]
 *   - `nudge`: reminders appended to tool results as usage nears `threshold`
 *     (default `safePointRatio`): from `threshold - within` (0.15), every `step`
 *     (0.05). The model decides; `false` turns it off.
 *   - `safePointRatio`: usage fraction (0-1) at which finishing a todo item
 *     compacts automatically; `false` turns it off. Default 0.65.
 *   - `summaryMaxTokens`: force headroom AND summary cap onto the live
 *     compaction-basic engine; `false` leaves the engine alone. Default
 *     (unset): headroom ~5% of the window, summary cap ~12% (see
 *     engine-tune.js); measured summaries at 64k run p90 ~4.8k tokens.
 *   - `mask`: batched masking of stale tool output and outdated file reads;
 *     `false` turns it off.
 *   - `maxOutputTokens`: cap on each request's reply reserve; `false` = off. Default 16384.
 *   - `bashMaxChars`: cap on one `bash`/`job_output` result (the full output is
 *     saved to a temp file either way); `false` = off. Default 8000. `read`
 *     results are no longer capped (v0.5.0).
 *   - `bashCap`: how the bash cap cuts. `"head-tail"` (default) keeps the head
 *     and tail; `"errors"` keeps error lines + the last N, falling back to
 *     head-tail when that is smaller.
 *   - `bashCapPatterns`: regex (string or RegExp) for the error lines in
 *     `bashCap: "errors"`. Default matches error|fail|fatal|exception|traceback|✘.
 *   - `adaptive`: let the mask policy learn from `recall_output` usage (never
 *     recalled -> mask sooner; recalled >=2x -> keep longer); `false` disables.
 *     `{ minSamples }` sets the per-class sample floor. Default on, minSamples 3.
 *   - `summaryHints`: inject a conditional compaction-guidance section into the
 *     system prompt to steer summaries; `false` disables; a string replaces the
 *     default text. Default on.
 *   - `prompt`: `{ report, dropSections, sections, maxSectionChars, maxContextChars }`.
 */
export function apply(ctx, config = {}) {
  ctx.effect(() => registerUpdateHost(ctx), 'cognitex: update restart route')
  // Live settings: a volatile edit remounts the body with fresh values, no dsh restart.
  // Per-agent state (chats, loop-guard strikes, stall trackers, nudge levels,
  // recall log, safe-point flags) is module-scoped and survives the remount
  // (REVIEW-2026-12-16 W13); only per-mount bookkeeping like the assembly-size
  // log report resets.
  let live
  let mounted
  const mount = () => {
    const values = snapshot(config)
    const key = JSON.stringify(values)
    if (key === mounted) return // some other plugin's live field changed
    mounted = key
    live?.dispose()
    live = ctx.plugin({ name: 'cognitex-live', inject: ['tools'], apply: child => registerPluginBody(child, values) })
  }
  mount()
  ctx.on('loader/volatile-update', mount)
}
