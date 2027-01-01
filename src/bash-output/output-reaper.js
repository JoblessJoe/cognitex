import { readdirSync, rmSync, rmdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { errData, record } from '../infra/ledger.js'
import { ANCHOR_MAX_AGE_MS } from '../anchor/anchor-reaper.js'

/** How long a saved full bash output survives in $TMPDIR before it is reaped. */
export const FULL_OUTPUT_MAX_AGE_MS = 48 * 60 * 60 * 1000

/**
 * Reap saved full bash outputs older than `maxAgeMs` from `dir`. Each
 * `saveFullOutput` reaps, so the dedicated $TMPDIR directory can't grow without
 * bound (a session that never ends would otherwise leave one file per capped
 * bash call forever). Only regular files are touched; a missing or unreadable
 * directory is a no-op. Returns the count removed; errors on individual files
 * are ignored (a stale file we can't unlink is not worth breaking a save over).
 * @param {string} dir
 * @param {{ maxAgeMs?: number, now?: number }} [options]
 * @returns {number} files removed
 */
export function reapFullOutputDir(dir, { maxAgeMs = FULL_OUTPUT_MAX_AGE_MS, now = Date.now() } = {}) {
  let removed = 0
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code !== 'ENOENT') record(null, 'error', errData('reapFullOutputDir readdir', error, { dir }))
    return 0
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const path = join(dir, entry.name)
    let stat
    try {
      stat = statSync(path)
    } catch (error) {
      record(null, 'error', errData('reapFullOutputDir stat', error, { path }))
      continue
    }
    if (now - stat.mtimeMs > maxAgeMs) {
      try {
        rmSync(path, { force: true })
        removed += 1
      } catch (error) {
        record(null, 'error', errData('reapFullOutputDir unlink', error, { path })) // leave the stale file; keep saving
      }
    }
  }
  return removed
}

/**
 * Full bash outputs live WITH the session, not in $TMPDIR: they are what the
 * model (and a reviewer) can no longer see once the result is capped, so they
 * are kept as long as the session's anchor file (30 days).
 */
export const OUTPUTS_MAX_AGE_MS = ANCHOR_MAX_AGE_MS

/**
 * Reap `<root>/<session>/*` files older than `maxAgeMs`, then empty session dirs.
 * @returns {number} files removed
 */
export function reapOutputTree(root, { maxAgeMs = OUTPUTS_MAX_AGE_MS, now = Date.now() } = {}) {
  let removed = 0
  let sessions
  try {
    sessions = readdirSync(root, { withFileTypes: true })
  } catch (error) {
    if (error?.code !== 'ENOENT') record(null, 'error', errData('reapOutputTree readdir', error, { root }))
    return 0
  }
  for (const dirent of sessions) {
    if (!dirent.isDirectory()) continue
    const dir = join(root, dirent.name)
    removed += reapFullOutputDir(dir, { maxAgeMs, now })
    try {
      if (readdirSync(dir).length === 0) rmdirSync(dir)
    } catch (error) {
      record(null, 'error', errData('reapOutputTree rmdir', error, { dir }))
    }
  }
  return removed
}
