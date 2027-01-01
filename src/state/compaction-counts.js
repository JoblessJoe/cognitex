import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cognitexHome, errData, record } from '../infra/ledger.js'
import { writeFileSafe } from '../infra/safe-fs.js'

/**
 * Per-session compaction counter (session.id -> count), maintained from the
 * `compaction/end` events below and PERSISTED to
 * `~/.dsh/cognitex/compactions.json` so the count survives dsh restarts
 * (same durability pattern as the recall-log snapshot, F2). The count is the
 * number of successful compactions observed for that session id across all
 * process lifetimes. Bounded: oldest entries evict past the cap (both in
 * memory and on save).
 */
const compactionCounts = new Map()
const COMPACTION_COUNT_MAX_SESSIONS = 512
export const compactionCountsPath = () => join(cognitexHome(), 'compactions.json')

/**
 * Read the persisted counter snapshot. Returns an empty Map on any problem
 * (missing, corrupt, wrong shape) — the counter just starts fresh.
 * @param {string} [path]
 * @returns {Map<string, number>}
 */
export function loadCompactionCounts(path = compactionCountsPath()) {
  const out = new Map()
  let data
  try {
    data = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    if (error?.code !== 'ENOENT') record(null, 'error', errData('loadCompactionCounts', error, { path }))
    return out
  }
  if (!data || data.version !== 1 || !data.counts || typeof data.counts !== 'object') return out
  for (const [id, count] of Object.entries(data.counts)) {
    if (typeof id === 'string' && id !== '' && Number.isSafeInteger(count) && count > 0) out.set(id, count)
    if (out.size >= COMPACTION_COUNT_MAX_SESSIONS) break
  }
  return out
}

/**
 * Write the counter snapshot atomically (tmp + rename). Never throws:
 * persistence is best-effort, never worth breaking a turn over.
 * @param {Map<string, number>} counts
 * @param {string} [path]
 * @returns {boolean} whether the write succeeded.
 */
export function saveCompactionCounts(counts, path = compactionCountsPath()) {
  try {
    // Merge-on-save: another process may have bumped other sessions since we loaded.
    // Per id the larger count wins; file-only ids go first (oldest) so the cap trims LRU.
    const merged = loadCompactionCounts(path)
    for (const [id, n] of counts) { const f = merged.get(id) ?? 0; merged.delete(id); merged.set(id, Math.max(n, f)) }
    while (merged.size > COMPACTION_COUNT_MAX_SESSIONS) merged.delete(merged.keys().next().value)
    counts.clear()
    for (const [id, n] of merged) counts.set(id, n)
    writeFileSafe(path, JSON.stringify({ version: 1, counts: Object.fromEntries(counts) }))
    return true
  } catch (error) {
    record(null, 'error', errData('saveCompactionCounts', error, { path }))
    return false
  }
}

/** Seed the in-memory counter from the persisted snapshot once per process. */
for (const [id, count] of loadCompactionCounts()) compactionCounts.set(id, count)

/**
 * Record one successful compaction for `id`; returns the new count.
 * @param {string} id - session id
 * @param {{ path?: string }} [opts] - snapshot path override (tests only)
 */
export function noteCompaction(id, opts = {}) {
  const count = (compactionCounts.get(id) ?? 0) + 1
  compactionCounts.delete(id) // delete then set: Map order is recency, so eviction below is LRU
  compactionCounts.set(id, count)
  while (compactionCounts.size > COMPACTION_COUNT_MAX_SESSIONS) {
    const oldest = compactionCounts.keys().next().value
    if (oldest === undefined) break
    compactionCounts.delete(oldest)
  }
  saveCompactionCounts(compactionCounts, opts.path)
  return count
}
/** Compactions counted so far for `id` (0 when never seen). */
export function compactionCountOf(id) {
  return compactionCounts.get(id) ?? 0
}
