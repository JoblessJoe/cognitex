import { homedir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_SAFE_POINT_RATIO, HARD_BACKSTOP_RATIO } from '../compaction/safe-point.js'
import { DEFAULT_SUMMARY_MAX_TOKENS } from '../compaction/engine-tune.js'
import { historyRewritesAllowed } from '../compat/dsh-compat.js'
import { DEFAULT_BASH_MAX_CHARS, DEFAULT_MAX_OUTPUT_TOKENS } from '../config/defaults.js'
import { compileBashCapPattern, parseAdaptiveConfig, parseSummaryHints } from '../config/config-parsers.js'
import { record } from '../infra/ledger.js'
import { MASK_DEFAULTS } from '../masking/mask-defaults.js'
import { queueNotice } from '../state/operator-notices.js'

/** A ratio setting must be a number strictly between 0 and 1, or `false` (= off). */
function assertRatioOrOff(name, value) {
  if (value !== false && (typeof value !== 'number' || !(value > 0 && value < 1))) {
    throw new Error(`cognitex: ${name} must be a number between 0 and 1, or false (got ${value})`)
  }
}

function assertPositiveIntegerOrOff(name, value) {
  if (value !== false && !(Number.isInteger(value) && value > 0)) {
    throw new Error(`cognitex: ${name} must be a positive integer, or false (got ${value})`)
  }
}

/** The bash-cap settings: cap size, cut mode, and the optional error-line regex (a rejected regex falls back to the default and notifies the operator). */
function resolveBashCap(config) {
  // v0.5.0: the delivery-time cap now applies to bash/job_output only (`read`
  // results are left to dsh's own 51,200 cap); hence the renamed key.
  const bashMaxChars = config.bashMaxChars ?? DEFAULT_BASH_MAX_CHARS
  if (bashMaxChars !== false && !(Number.isInteger(bashMaxChars) && bashMaxChars >= 1000)) {
    throw new Error(`cognitex: bashMaxChars must be an integer >= 1000, or false (got ${bashMaxChars})`)
  }
  // T8: bash cap mode. "head-tail" (default) keeps head + tail; "errors" keeps
  // error lines + the last N (falling back to head-tail when that is smaller).
  const bashCap = config.bashCap ?? 'head-tail'
  if (bashCap !== 'head-tail' && bashCap !== 'errors') {
    throw new Error(`cognitex: bashCap must be "head-tail" or "errors" (got ${bashCap})`)
  }
  const compiled = compileBashCapPattern(config.bashCapPatterns)
  if (compiled.fallback) {
    record(null, 'config', { reason: 'bashCapPatterns-fallback', why: compiled.fallback, length: String(config.bashCapPatterns?.source ?? config.bashCapPatterns ?? '').length })
    queueNotice(null, `cognitex: bashCapPatterns rejected (${compiled.fallback}); using the default error pattern.`)
  }
  return { bashMaxChars, bashCap, bashCapPatterns: compiled.pattern }
}

/** The task-anchor settings, with defaults filled in (`{ enabled: false }` when the anchor is off). Not validated here. */
function resolveAnchorConfig(config) {
  if (config.anchor === false) return { enabled: false }
  return { enabled: true, dir: join(homedir(), '.dsh', 'anchors'), everySteps: 15, stallSteps: 8, goalReset: 'auto', retainDays: 30, ...(config.anchor ?? {}) }
}

/**
 * Turn the raw plugin config into the values the plugin acts on: defaults
 * filled in, bad values rejected with a `cognitex: <key> must ...` error.
 * Side effects: records the dsh compatibility verdict and queues an operator
 * notice for a rejected `bashCapPatterns`.
 */
export function resolveSettings(config) {
  const safeRatio = config.safePointRatio ?? DEFAULT_SAFE_POINT_RATIO
  assertRatioOrOff('safePointRatio', safeRatio)
  // Hard backstop: past this share, compact at ANY step (no safe point needed), so a chat never fills up.
  const hardRatio = config.hardRatio ?? HARD_BACKSTOP_RATIO
  assertRatioOrOff('hardRatio', hardRatio)
  const summaryMaxTokens = config.summaryMaxTokens ?? DEFAULT_SUMMARY_MAX_TOKENS
  assertPositiveIntegerOrOff('summaryMaxTokens', summaryMaxTokens)
  const rewritesOk = historyRewritesAllowed()
  const mask = config.mask === false || !rewritesOk ? false : { ...MASK_DEFAULTS, ...(config.mask ?? {}) }
  const adaptive = parseAdaptiveConfig(config.adaptive)
  const maxOutputTokens = config.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS
  assertPositiveIntegerOrOff('maxOutputTokens', maxOutputTokens)
  const bashCap = resolveBashCap(config)
  const prompt = { report: true, ...(config.prompt ?? {}) }
  // T7: steer the compaction summary by injecting a conditional guidance
  // section into the system prompt. Default on; `false` disables; a string
  // replaces the default text.
  const summaryHints = parseSummaryHints(config.summaryHints)
  return {
    safeRatio, hardRatio, summaryMaxTokens, rewritesOk, mask, adaptive, maxOutputTokens, ...bashCap, prompt, summaryHints,
    anchor: resolveAnchorConfig(config),
  }
}
