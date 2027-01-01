import { posix, resolve } from 'node:path'

/** One key per file: strips `./` and `//`, resolves against `cwd` when known (B15). */
export function normalizePath(path, cwd) {
  return typeof cwd === 'string' && cwd !== '' ? resolve(cwd, path) : posix.normalize(path)
}

/** Line-number range shown by a read result, from its `N: text` lines. */
export function readRange(text) {
  let first
  let last
  for (const line of String(text).split('\n')) {
    const match = /^(\d+): /.exec(line)
    if (match === null) continue
    const n = Number(match[1])
    if (first === undefined) first = n
    last = n
  }
  return first === undefined ? undefined : { first, last }
}

/**
 * Cut a read result to at most `maxChars`, at a line boundary, with a
 * continuation footer. Returns undefined when it already fits.
 * @param {string} text
 * @param {number} maxChars
 */
export function capReadText(text, maxChars) {
  if (text.length <= maxChars) return undefined
  const lines = text.split('\n')
  const kept = []
  let size = 0
  let lastNumber
  for (const line of lines) {
    const match = /^(\d+): /.exec(line)
    if (match === null) continue // drop dsh's own footer; ours replaces it
    if (size + line.length + 1 > maxChars && kept.length > 0) break
    kept.push(line)
    size += line.length + 1
    lastNumber = Number(match[1])
  }
  if (lastNumber === undefined) return undefined
  const firstNumber = Number(/^(\d+): /.exec(kept[0])[1])
  return `${kept.join('\n')}\n\n(Output capped by cognitex to save context. Showing lines `
    + `${firstNumber}-${lastNumber}. Use offset=${lastNumber + 1} to continue.)`
}
