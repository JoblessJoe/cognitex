import { DEFAULT_SAFE_POINT_RATIO, HARD_BACKSTOP_RATIO } from '../compaction/safe-point.js'
import { MASK_DEFAULTS } from '../masking/mask-defaults.js'
import { NUDGE_DEFAULTS } from '../context/nudge.js'
import { DEFAULT_BASH_MAX_CHARS, DEFAULT_MAX_OUTPUT_TOKENS } from './defaults.js'

/**
 * The EFFECTIVE configuration values the plugin actually acts on, with
 * defaults filled in — served on /cognitex/window so the settings card shows
 * real numbers instead of hardcoded defaults that drift from the host
 * (REVIEW-2026-12-16 F4, fixes B6's class permanently). Pure.
 * @param {any} config - the plugin's resolved config object.
 */
export function effectiveConfig(config) {
  const num = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)
  const safePointRatio = config?.safePointRatio ?? DEFAULT_SAFE_POINT_RATIO
  const nudge = config?.nudge && typeof config.nudge === 'object' ? config.nudge : {}
  const mask = config?.mask === false ? false : { ...MASK_DEFAULTS, ...(config?.mask ?? {}) }
  // Keys match what the settings card (client.js) reads: safe/hard/within/
  // step/after/minChars/bash/reply. `false` values stay false so the card can
  // tell "off" from "unset".
  return {
    safe: safePointRatio === false ? false : num(safePointRatio, DEFAULT_SAFE_POINT_RATIO),
    hard: config?.hardRatio === false ? false : num(config?.hardRatio, HARD_BACKSTOP_RATIO),
    within: num(nudge.within, NUDGE_DEFAULTS.within),
    step: num(nudge.step, NUDGE_DEFAULTS.step),
    // The card's nudge-threshold fallback when auto-compact is off: the same
    // value the host's nudge listener uses (safeRatio, else the default).
    nudgeThreshold: safePointRatio === false ? DEFAULT_SAFE_POINT_RATIO : num(safePointRatio, DEFAULT_SAFE_POINT_RATIO),
    after: mask === false ? false : num(mask.afterSteps, MASK_DEFAULTS.afterSteps),
    minChars: mask === false ? false : num(mask.minChars, MASK_DEFAULTS.minChars),
    bash: config?.bashMaxChars === false ? false : num(config?.bashMaxChars, DEFAULT_BASH_MAX_CHARS),
    reply: config?.maxOutputTokens === false ? false : num(config?.maxOutputTokens, DEFAULT_MAX_OUTPUT_TOKENS),
    nudge: config?.nudge !== false && nudge.enabled !== false,
    mask: mask !== false,
    loopGuard: config?.loopGuard !== false,
    anchor: config?.anchor !== false,
  }
}
