import { ADAPTIVE_DEFAULT_MIN_SAMPLES } from '../masking/adaptive.js'
import { DEFAULT_SUMMARY_HINTS } from '../context/prompt-trim.js'

/**
 * Parse the T6 `adaptive` config: `true` (default on) or `false` to disable, or
 * `{ minSamples }` to raise the class-sample floor before a class is trusted.
 * @returns {{ enabled: boolean, minSamples: number }}
 */
export function parseAdaptiveConfig(value) {
  if (value === false) return { enabled: false, minSamples: ADAPTIVE_DEFAULT_MIN_SAMPLES }
  const isPlainObject = value !== null && typeof value === 'object' && !Array.isArray(value)
  // Absent (undefined), `true`, or a plain object are valid; anything else —
  // e.g. a YAML string "false", a number, an array — is a config error, not
  // silently "on by default" (matches the strictness of the other parsers).
  if (value !== undefined && value !== true && !isPlainObject) {
    throw new Error(`cognitex: adaptive must be true, false, or { minSamples } (got ${Array.isArray(value) ? 'array' : typeof value})`)
  }
  let minSamples = ADAPTIVE_DEFAULT_MIN_SAMPLES
  if (isPlainObject && value.minSamples !== undefined) {
    if (!Number.isInteger(value.minSamples) || value.minSamples < 1) {
      throw new Error(`cognitex: adaptive.minSamples must be a positive integer (got ${value.minSamples})`)
    }
    minSamples = value.minSamples
  }
  return { enabled: true, minSamples }
}

/**
 * Parse the T7 `summaryHints` config: `true`/`undefined` -> default text,
 * `false` -> off, a non-empty string -> custom text.
 * @returns {string | null} the guidance text to inject, or `null` to disable.
 */
export function parseSummaryHints(value) {
  if (value === false || value === undefined || value === true) {
    return value === false ? null : DEFAULT_SUMMARY_HINTS
  }
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  throw new Error(`cognitex: summaryHints must be true, false, or a non-empty string (got ${typeof value})`)
}

// ---- bashCapPatterns validation (B12) ---------------------------------------
const BASH_PATTERN_MAX_LEN = 200
/** Heuristic ReDoS guard: a quantified group that itself contains a quantifier, e.g. (a+)+ or (.*)*. */
const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\s*(?:[+*]|\{\d)/
/**
 * Compile the user's error-line regex. Never throws: a bad value yields
 * `{ pattern: undefined, fallback: <reason> }` (the caller records it and the
 * default pattern is used). `undefined` input = nothing configured.
 * @returns {{ pattern?: RegExp, fallback: string | null }}
 */
export function compileBashCapPattern(value) {
  if (value === undefined) return { pattern: undefined, fallback: null }
  const source = value instanceof RegExp ? value.source : value
  if (typeof source !== 'string') return { pattern: undefined, fallback: 'wrong-type' }
  if (source.length > BASH_PATTERN_MAX_LEN) return { pattern: undefined, fallback: 'too-long' }
  if (NESTED_QUANTIFIER.test(source)) return { pattern: undefined, fallback: 'nested-quantifier' }
  try {
    return { pattern: value instanceof RegExp ? value : new RegExp(source, 'i'), fallback: null }
  } catch {
    return { pattern: undefined, fallback: 'invalid-regex' } // ledger-exempt: returned as `fallback`, the caller records it
  }
}
