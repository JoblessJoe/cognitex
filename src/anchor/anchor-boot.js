import { homedir } from 'node:os'
import { join } from 'node:path'
import { record } from '../infra/ledger.js'
import { reapAnchorFiles } from './anchor-reaper.js'

/** Whether the startup sweep of ~/.dsh/anchors already ran this process. */
let reapedAnchorDirs = false

/**
 * Reap anchor files from sessions closed long ago (once per process; a
 * settings remount must not sweep the directory again mid-session). Runs
 * even when the anchor is DISABLED, so profiles that turned it off still
 * clean up files older sessions left behind (REVIEW-2026-12-16 B10).
 */
function reapStaleAnchorFilesOnce(ctx, anchor) {
  if (reapedAnchorDirs) return
  reapedAnchorDirs = true
  const dirs = new Set([join(homedir(), '.dsh', 'anchors')])
  if (anchor.enabled && typeof anchor.dir === 'string' && anchor.dir !== '') dirs.add(anchor.dir)
  let removed = 0
  for (const dir of dirs) removed += reapAnchorFiles(dir, { maxAgeMs: (anchor.retainDays ?? 30) * 86_400_000 })
  if (removed > 0) {
    record(null, 'reap', { reason: 'stale-anchor-files', removed, dirs: [...dirs] })
    ctx.logger?.info?.(`cognitex: reaped ${removed} stale anchor file(s)`)
  }
}

function assertValidAnchorSettings(anchor) {
  if (!anchor.enabled) return
  if (!(Number.isInteger(anchor.everySteps) && anchor.everySteps >= 3)) {
    throw new Error(`cognitex: anchor.everySteps must be an integer >= 3 (got ${anchor.everySteps})`)
  }
  if (!(Number.isInteger(anchor.stallSteps) && anchor.stallSteps >= 2)) {
    throw new Error(`cognitex: anchor.stallSteps must be an integer >= 2 (got ${anchor.stallSteps})`)
  }
  if (typeof anchor.dir !== 'string' || anchor.dir === '') {
    throw new Error('cognitex: anchor.dir must be a non-empty string')
  }
}

/** Startup housekeeping for the task anchor: sweep stale files once per process, then validate the settings. */
export function prepareAnchor(runtime) {
  const { anchor } = runtime.settings
  reapStaleAnchorFilesOnce(runtime.ctx, anchor)
  assertValidAnchorSettings(anchor)
}
