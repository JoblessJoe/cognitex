/**
 * T8: the error-line pattern for `bashCap: "errors"`. Matches the usual
 * failure markers case-insensitively. Configurable via `bashCapPatterns`.
 */
export const BASH_ERROR_LINE_PATTERN = /error|fail|fatal|exception|traceback|✘/i

/** T8: in errors mode the last N lines are always kept (exit code lands there). */
export const BASH_ERROR_TAIL_LINES = 50

/**
 * The explicit full-log override: the marker names the file the untouched
 * output was saved to and tells the model to page it or grep it instead of
 * re-running the command.
 * @param {string} [fullPath] @param {number} [totalChars]
 */
function fullLogMarker(fullPath, totalChars) {
  if (!fullPath) return 'Narrow the command (grep, head, a smaller range) to see the middle.'
  const size = typeof totalChars === 'number' ? ` (${totalChars} chars)` : ''
  return `Full output${size} saved to ${fullPath} — use the read or grep tool on that path (read takes offset to page) when you need more; don't re-run the command.`
}

/** Keep the head and the tail (errors and exit codes land at the end), drop the middle. */
function headTailCap(text, maxChars, fullPath) {
  const headSize = Math.floor(maxChars * 0.6)
  const tailSize = maxChars - headSize
  let head = text.slice(0, headSize)
  let tail = text.slice(-tailSize)
  // line-align so no half lines reach the model
  if (head.lastIndexOf('\n') > headSize / 2) head = head.slice(0, head.lastIndexOf('\n'))
  if (tail.indexOf('\n') !== -1 && tail.indexOf('\n') < tailSize / 2) tail = tail.slice(tail.indexOf('\n') + 1)
  const dropped = text.length - head.length - tail.length
  return `${head}\n\n[… cognitex cut ${dropped} chars from the middle of this output. `
    + `${fullLogMarker(fullPath, text.length)}]\n\n${tail}`
}

/**
 * T8: errors mode. Keep the lines that look like failures plus the last N
 * lines, drop the rest. NOT bounded by `maxChars`; the caller compares the
 * result length against head-tail and uses whichever is smaller.
 * @param {string} text @param {string} [fullPath]
 * @param {{ patterns?: RegExp, tailLines?: number }} options
 */
function errorsCap(text, fullPath, { patterns = BASH_ERROR_LINE_PATTERN, tailLines = BASH_ERROR_TAIL_LINES } = {}) {
  // A /g regex would advance `lastIndex` across `.test()` calls and skip
  // alternate lines; strip the flag so the pattern is a pure per-line test
  // (REVIEW-2026-12-16 B9). Config strings compile with 'i' only, but a
  // hand-edited profile can pass a RegExp object.
  const re = patterns.global ? new RegExp(patterns.source, patterns.flags.replace(/g/g, '')) : patterns
  const lines = text.split('\n')
  const keep = new Set()
  for (let i = 0; i < lines.length; i += 1) {
    if (re.test(lines[i])) keep.add(i)
  }
  for (let i = Math.max(0, lines.length - tailLines); i < lines.length; i += 1) keep.add(i)
  const kept = lines.filter((_line, i) => keep.has(i))
  const droppedLines = lines.length - kept.length
  if (droppedLines === 0) return undefined // nothing to cut
  return `[… cognitex kept ${kept.length} of ${lines.length} lines (error lines + last ${tailLines}). `
    + `${fullLogMarker(fullPath, text.length)}]\n\n${kept.join('\n')}`
}

/**
 * Cap one `bash` result. `mode` is `"head-tail"` (default: keep head + tail,
 * drop the middle) or `"errors"` (keep error lines + last N; fall back to
 * head-tail when that is smaller). `fullPath` is where the untouched text was
 * saved so the model can grep/read it instead of re-running the command.
 * Returns `undefined` when the text already fits.
 * @param {string} text @param {number} maxChars @param {string} [fullPath]
 * @param {{ mode?: 'head-tail' | 'errors', patterns?: RegExp, tailLines?: number }} [options]
 */
export function capBashText(text, maxChars, fullPath, options = {}) {
  if (text.length <= maxChars) return undefined
  const headTail = headTailCap(text, maxChars, fullPath)
  if (options.mode !== 'errors') return headTail
  const errors = errorsCap(text, fullPath, options)
  // Use errors-only only when it is actually smaller; otherwise head-tail.
  return errors !== undefined && errors.length < headTail.length ? errors : headTail
}
