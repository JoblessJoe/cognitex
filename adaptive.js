/**
 * T6: adaptive masking — the mask policy learns from what the model actually
 * does with `recall_output`, instead of trusting a fixed 4-step age heuristic.
 *
 * The only state is the plugin's recall log (index.js): every recall is one
 * entry. The log is module-scoped (survives a settings remount) and its
 * per-class aggregates are ALSO persisted to ~/.dsh/cognitex/recall-log.json,
 * so the policy survives a process restart instead of re-learning from zero
 * (REVIEW-2026-12-16 W13/F2). This module is pure over that log so test.js
 * can drive it without a running harness.
 *
 * Feedback loop (computed once per safe point, in index.js):
 *   - a class (tool name) whose masked ids are never recalled is cheap to mask
 *     -> bias the T5 ordering toward it (higher effective weight);
 *   - a class recalled >=2x often matters -> keep it visible longer (raise the
 *     effective age threshold, i.e. multiply it).
 * Below `minSamples` of a class we have no signal and fall back to the fixed
 * heuristic.
 */

<<<<<<< HEAD
import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { randomBytes } from 'node:crypto'
=======
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileSafe, cognitexHome } from './safefs.js'
>>>>>>> worktree-agent-a9ba7adf9cd92036a
import { record, errData } from './ledger.js'

/** Minimum class samples before we trust the signal for that class. */
export const ADAPTIVE_DEFAULT_MIN_SAMPLES = 3

/** An unrecalled entry only counts toward `never` after this many later steps (it had no chance to be asked for yet). */
export const ADAPTIVE_YOUNG_STEPS = 8

/**
 * Aggregate recall entries per tool-name class.
 * Unbiased: an unrecalled entry younger than `youngSteps` (needs `entry.step`
 * and `currentStep`; step-less legacy entries count as old) is skipped, and
 * with `model` set, entries from a different known model are ignored.
 * @param {{ name?: string, count: number, masked?: boolean, step?: number, model?: string }[]} entries
 * @param {{ currentStep?: number, youngSteps?: number, model?: string }} [options]
 * @returns {Map<string, { samples: number, never: number, often: number }>}
 */
export function recallClassStats(entries, { currentStep, youngSteps = ADAPTIVE_YOUNG_STEPS, model } = {}) {
  const byName = new Map()
  for (const entry of entries ?? []) {
    if (!entry || entry.name === undefined || entry.masked === false) continue
    if (model !== undefined && entry.model !== undefined && entry.model !== model) continue
    if (entry.count === 0 && Number.isFinite(entry.step) && Number.isFinite(currentStep) && currentStep - entry.step < youngSteps) continue
    const stats = byName.get(entry.name) ?? { samples: 0, never: 0, often: 0 }
    stats.samples += 1
    if (entry.count === 0) stats.never += 1
    else if (entry.count >= 2) stats.often += 1
    byName.set(entry.name, stats)
  }
  return byName
}

/**
 * The per-class adjustments to apply to the fixed mask heuristic.
 * @param {{ name?: string, count: number, masked?: boolean }[]} entries - recall log.
 * @param {{ minSamples?: number, currentStep?: number, youngSteps?: number, model?: string }} [options]
 * @returns {{
 *   afterStepsMultiplier: Record<string, number>,
 *   weightBonus: Record<string, number>,
 * }} - `afterStepsMultiplier[name]` (>1 keeps that class visible longer),
 * `weightBonus[name]` (>0 masks it sooner). Names below `minSamples` are absent.
 */
export function adaptiveMasking(entries, { minSamples = ADAPTIVE_DEFAULT_MIN_SAMPLES, ...ageOptions } = {}) {
  const stats = recallClassStats(entries, ageOptions)
  return maskingFromStats(stats, { minSamples })
}

/**
 * Same adjustment as `adaptiveMasking`, but from pre-aggregated class stats —
 * so persisted stats (adaptive.json) and live-log stats can be MERGED before
 * the threshold is applied (REVIEW-2026-12-16 F2). Pure.
 * @param {Map<string, { samples: number, never: number, often: number }>} stats
 * @param {{ minSamples?: number }} [options]
 */
export function maskingFromStats(stats, { minSamples = ADAPTIVE_DEFAULT_MIN_SAMPLES } = {}) {
  const afterStepsMultiplier = {}
  const weightBonus = {}
  for (const [name, s] of stats) {
    // Below minSamples of a class we have no signal: fall back to the fixed
    // heuristic for that class (no adjustment).
    if (s.samples < minSamples) continue
    if (s.often >= 1) {
      // Something of this class was recalled >=2x: it matters, so keep it
      // visible longer (raise the effective age threshold).
      afterStepsMultiplier[name] = 2
    } else if (s.never === s.samples) {
      // Nothing of this class was ever asked back: safe to mask sooner, so bias
      // the T5 ordering toward it.
      weightBonus[name] = 1
    }
  }
  return { afterStepsMultiplier, weightBonus }
}

// ---- persistence (recall-log snapshot) -------------------------------------
// The whole recall log (the adaptive policy's only state) is snapshotted to
// ~/.dsh/cognitex/recall-log.json and seeded back at import, so the policy
// survives a process restart instead of re-learning from zero
// (REVIEW-2026-12-16 W13/F2). Entries are `{ seq, name, count, masked }`;
// seq collisions across sessions are harmless — a session only ever recalls
// ids it masked itself, and masking that seq overwrites any stale entry.
// A corrupt/unreadable file is ignored (fresh start), never thrown into boot.

/** Optional `step` / `model` fields (absent in version-1 files written before they existed; the format stays version 1). */
function extraOf(e) {
  return {
    ...(Number.isFinite(e.step) ? { step: e.step } : {}),
    ...(typeof e.model === 'string' && e.model !== '' ? { model: e.model } : {}),
  }
}

/** Default persistence path: ~/.dsh/cognitex/recall-log.json. */
export function recallLogStorePath() {
  return join(cognitexHome(), 'recall-log.json')
}

/**
 * Read the persisted log snapshot. Returns [] on any problem (missing,
 * corrupt, wrong shape) — the policy just starts fresh.
 * @param {string} [path]
 * @returns {{ seq: number, name: string, count: number, masked: boolean }[]}
 */
export function loadRecallLogSnapshot(path = recallLogStorePath()) {
  let data
  try {
    data = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    if (error?.code !== 'ENOENT') record(null, 'error', errData('loadRecallLogSnapshot', error, { path }))
    return []
  }
  if (!data || data.version !== 1 || !Array.isArray(data.entries)) return []
  const out = []
  for (const e of data.entries) {
    if (!e || typeof e.seq !== 'number' || !Number.isSafeInteger(e.seq)) continue
    if (typeof e.name !== 'string' || e.name === '') continue
    const count = Number.isFinite(e.count) ? Math.max(0, Math.floor(e.count)) : 0
    // Carry the masking-session binding through (2026-12-27 review) so the
    // cross-session recall guard survives a restart. Absent on pre-fix files.
    const session = typeof e.session === 'string' && e.session !== '' ? e.session : undefined
    out.push({ seq: e.seq, name: e.name, count, masked: e.masked !== false, ...(session ? { session } : {}), ...extraOf(e) })
    if (out.length >= RECALL_LOG_SNAPSHOT_MAX) break
  }
  return out
}

/** Cap on entries written to the snapshot file (the live log caps lower). */
export const RECALL_LOG_SNAPSHOT_MAX = 512

/**
 * Write the log snapshot atomically (tmp + rename). Never throws:
 * persistence is a best-effort optimization, never worth breaking a turn over.
 * @param {{ seq: number, name?: string, count: number, masked?: boolean }[]} entries
 * @param {string} [path]
 * @returns {boolean} whether the write succeeded.
 */
export function saveRecallLogSnapshot(entries, path = recallLogStorePath()) {
  // Merge-on-save: another process may have saved since we loaded. Its rows
  // we do not hold stay; for a shared seq our row wins but the count is the max.
  const merged = new Map(loadRecallLogSnapshot(path).map(e => [e.seq, e]))
  for (const e of entries ?? []) {
    if (!e || typeof e.seq !== 'number' || e.name === undefined) continue
    const prior = merged.get(e.seq)
    merged.delete(e.seq)
    merged.set(e.seq, prior && prior.name === e.name ? { ...e, count: Math.max(e.count ?? 0, prior.count) } : e)
  }
  const out = []
  for (const e of [...merged.values()].slice(-RECALL_LOG_SNAPSHOT_MAX)) {
    if (!e || typeof e.seq !== 'number' || e.name === undefined) continue
    // Persist the masking-session binding (2026-12-27 review); absent = legacy.
    const session = typeof e.session === 'string' && e.session !== '' ? e.session : undefined
    out.push({ seq: e.seq, name: e.name, count: e.count ?? 0, masked: e.masked !== false, ...(session ? { session } : {}), ...extraOf(e) })
    if (out.length >= RECALL_LOG_SNAPSHOT_MAX) break
  }
<<<<<<< HEAD
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
=======
>>>>>>> worktree-agent-a9ba7adf9cd92036a
  try {
    writeFileSafe(path, JSON.stringify({ version: 1, entries: out }))
    return true
  } catch (error) {
    record(null, 'error', errData('saveRecallLogSnapshot', error, { path }))
    return false
  }
}
