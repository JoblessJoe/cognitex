import { readFileSync } from 'node:fs'
import { record, errData } from '../infra/ledger.js'
import { writeFileSafe } from '../infra/safe-fs.js'

/**
 * Write the anchor file (mkdir -p the directory). Atomic: write to a temp
 * file then rename, so a crash mid-write can never leave a truncated anchor —
 * the one durable artifact the whole plugin guarantees (REVIEW-2026-12-16 B8).
 * Never throws: a failed write must not break the turn — the caller logs and
 * continues with the in-memory path.
 * @returns {boolean} whether the write succeeded.
 */
export function writeAnchorFile(path, text) {
  try {
    writeFileSafe(path, text)
    return true
  } catch (error) {
    record(null, 'error', errData('writeAnchorFile', error, { path }))
    return false
  }
}

/** Read the anchor file, or null when absent/unreadable. */
export function readAnchorFile(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') record(null, 'error', errData('readAnchorFile', error, { path }))
    return null
  }
}

