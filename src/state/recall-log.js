import { loadRecallLogSnapshot, saveRecallLogSnapshot } from '../masking/adaptive.js'
import { toolCallsById, toolNameForCalls } from '../masking/tool-calls.js'
import { stepOf } from '../infra/ledger.js'

/** Max entries in the in-memory recall log; the oldest are evicted when it grows past this. */
export const RECALL_LOG_MAX_ENTRIES = 256

/** The adaptive masking policy's only state: seq -> { name, count, masked } (module-scoped, survives a settings remount). */
export const recallLog = new Map()

// Seed the recall log from the persisted snapshot once per process (F2). A
// corrupt/missing file simply starts fresh (loadRecallLogSnapshot never
// throws). Rows keep their masking-session binding (`session`, 2026-12-27
// review): a recall of a bare seq this session never masked does not bump
// another session's count. Pre-fix snapshots have no binding and still count
// (legacy behavior, one process generation).
for (const entry of loadRecallLogSnapshot()) {
  if (!recallLog.has(entry.seq)) recallLog.set(entry.seq, { name: entry.name, count: entry.count, masked: entry.masked, ...(entry.step !== undefined ? { step: entry.step } : {}), ...(entry.model ? { model: entry.model } : {}), ...(entry.session ? { session: entry.session } : {}) })
}

/** Throttled recall-log snapshot save (F2). Forced on every masking batch. */
let lastRecallLogSave = 0
export function saveRecallLogSnapshotThrottled(force = false) {
  const now = Date.now()
  if (!force && now - lastRecallLogSave < RECALL_LOG_SAVE_THROTTLE_MS) return
  lastRecallLogSave = now
  saveRecallLogSnapshot([...recallLog.values()])
}
/** Min ms between two throttled snapshot saves. */
const RECALL_LOG_SAVE_THROTTLE_MS = 5_000

/** Values of the T6 recall log Map, as the array `adaptiveMasking` expects. */
export function recallLogEntries(log) {
  return [...log.values()]
}

/**
 * Keep the in-memory recall log bounded. It grows every masking batch and is
 * the adaptive policy's only state; a process restart resets it (intended), so
 * evicting the oldest entries is consistent with "re-learn from scratch". Map
 * iteration order is insertion order, and recallOutput refreshes an entry's
 * recency when it is read back, so the front of the map is the longest-ago
 * masked-and-untouched ids — evict those first. Returns the count evicted.
 * @param {Map<number, { name?: string, count: number, masked?: boolean }>} log
 * @param {number} [max]
 * @returns {number} entries evicted
 */
export function pruneRecallLog(log, max = RECALL_LOG_MAX_ENTRIES) {
  if (!log || log.size <= max) return 0
  let evicted = 0
  for (const key of log.keys()) {
    if (log.size <= max) break
    log.delete(key)
    evicted += 1
  }
  return evicted
}

/**
 * Record freshly hand-curated (dropped) outputs in the recall log so the
 * adaptive masking policy learns from them exactly like auto-masked ones
 * (REVIEW-2026-12-16 B4). Pure over the log + session; prunes to the cap.
 * @param {Map<number, { name?: string, count: number, masked?: boolean }>} recallLog
 * @param {any} session
 * @param {{ seq: number, message: any }[]} toDrop - the candidates that were masked.
 */
export function logCuratedMasks(recallLog, session, toDrop) {
  const calls = toolCallsById(session)
  const route = session.requestContext?.()
  const model = route?.provider && route?.model ? `${route.provider}/${route.model}` : undefined
  for (const c of toDrop) {
    const name = toolNameForCalls(calls, c.message)
    if (name !== undefined) recallLog.set(c.seq, { name, count: 0, masked: true, ...(stepOf(session) !== undefined ? { step: stepOf(session) } : {}), ...(model ? { model } : {}), ...(session.id ? { session: session.id } : {}) })
  }
  pruneRecallLog(recallLog)
}
