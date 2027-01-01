export const MASK_DEFAULTS = Object.freeze({
  /** A result is stale once this many later model steps exist. */
  afterSteps: 4,
  /** Results with less text than this are left alone (not worth a cache miss). */
  minChars: 2000,
  /** Leading characters of the original kept visible in the mask. */
  previewChars: 300,
  /** Mask in one batch once stale output adds up to this share of the window. */
  batchRatio: 0.1,
  /** Also hide file reads made outdated by a later read or write of the same file. */
  dedupeReads: true,
  /** Outdated reads smaller than this are left alone. */
  dedupeMinChars: 500,
  /**
   * Tool names that are never masked: their results carry user-authored state
   * that cannot be re-obtained (an `ask_user_question` answer is gone once the
   * model moves on). Configurable; the default covers the one we know is
   * unreproducible.
   */
  neverMask: ['ask_user_question'],
})

/**
 * T5: re-obtainability weight per tool. Higher = cheaper to get back, so mask
 * it SOONER; lower = possibly unreproducible, so keep it longer. A `read` is
 * nearly free to re-run, `glob`/`grep` a cheap re-run, `bash`/`job_output`
 * possibly one-off state, and an unknown tool is treated cautiously (like
 * bash). `ask_user_question` is excluded via `neverMask`, not here.
 */
const RESTORE_WEIGHT = {
  read: 3,
  glob: 2,
  grep: 2,
  bash: 1,
  job_output: 1,
}
const DEFAULT_WEIGHT = 1

/** The re-obtainability weight for a resolved tool name (unknown = cautious). */
export function weightForName(name) {
  return name === undefined ? DEFAULT_WEIGHT : (RESTORE_WEIGHT[name] ?? DEFAULT_WEIGHT)
}

