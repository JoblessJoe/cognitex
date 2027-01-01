export const NOTHING_MASKED = () => ({ masked: 0, tokensSaved: 0 })
/** Batch size in tokens when the window is unknown. */
export const FALLBACK_BATCH_TOKENS = 8192

/** Masking is off when configured off, or when the first-use self-check switched it off. */
export function isMaskingOff(mask, selfCheck) {
  return mask === false || selfCheck.isBroken()
}

/** Sum of `key` over `rows`. */
export function sumOf(rows, key) {
  return rows.reduce((total, row) => total + (row[key] ?? 0), 0)
}
