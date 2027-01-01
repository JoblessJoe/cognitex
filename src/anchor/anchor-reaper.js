import { readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { errData, record } from '../infra/ledger.js'

/**
 * Reap anchor files for sessions closed longer than `maxAgeMs`. Every session
 * with the anchor enabled leaves a `~/.dsh/anchors/<session>.md` behind; without
 * this they accumulate forever (one small file per chat, thousands over a
 * lifetime). Same reaping pattern as `reapFullOutputDir` for capped bash
 * output: age on mtime, regular files only, never throw into boot. The anchor
 * is per-session state, so a file older than 30 days belongs to a session
 * that is gone or archived — nothing reads it back.
 * @param {string} dir anchor directory
 * @param {{ maxAgeMs?: number, now?: number }} [options]
 * @returns {number} files removed
 */
export function reapAnchorFiles(dir, { maxAgeMs = ANCHOR_MAX_AGE_MS, now = Date.now() } = {}) {
  let removed = 0
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code !== 'ENOENT') record(null, 'error', errData('reapAnchorFiles readdir', error, { dir }))
    return 0 // no directory yet: nothing to reap
  }
  for (const entry of entries) {
    // Anchor files (`<session>.md`) and orphaned atomic-write temp files
    // (`<session>.md.tmp-<pid>`, left behind if a write crashed — B8).
    if (!entry.isFile() || !(entry.name.endsWith('.md') || /\.md\.tmp-\d+$/.test(entry.name))) continue
    const path = join(dir, entry.name)
    let stat
    try {
      stat = statSync(path)
    } catch (error) {
      record(null, 'error', errData('reapAnchorFiles stat', error, { path }))
      continue
    }
    if (now - stat.mtimeMs <= maxAgeMs) continue
    try {
      unlinkSync(path)
      removed += 1
    } catch (error) {
      record(null, 'error', errData('reapAnchorFiles unlink', error, { path })) // not worth breaking boot over
    }
  }
  return removed
}

/** Anchor files older than this are reaped at startup (30 days). */
export const ANCHOR_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
