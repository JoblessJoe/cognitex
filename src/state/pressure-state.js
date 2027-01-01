import { summarizeContextUsage } from '../context/context-usage.js'

/**
 * Memoized read of the `contextPressure` projection state, keyed by
 * (session id, session seq).
 *
 * Why not `projections.stateOf(session, key)` directly:
 *  - it is deprecated (one warning per key per registry, then removal risk);
 *  - it re-folds every registered unit to the session cursor on EVERY call,
 *    and `poolShare` reads it once per live chat on every pre-step.
 *
 * The state is a pure fold of committed events, so the same `session.seq`
 * always yields the same state — the memo is semantically identical, and
 * appending anything (masking, compaction, a step) moves the seq and busts
 * the cache for free. This is also the single choke point to rewrite when
 * upstream finally removes `stateOf` (BUGS.md 2026-12-13).
 * @param {any} projections - the `sessionProjections` service
 * @param {any} session
 */
const pressureMemo = new WeakMap()
/** Sessions remembered per registry; the oldest are dropped past this (Map order = insertion). */
const PRESSURE_MEMO_MAX_SESSIONS = 64
export function pressureStateOf(projections, session) {
  let bySession = pressureMemo.get(projections)
  if (!bySession) pressureMemo.set(projections, bySession = new Map())
  const cached = bySession.get(session.id)
  if (cached !== undefined && cached.seq === session.seq) return cached.state
  const state = projections.stateOf(session, 'contextPressure')
  if (bySession.size >= PRESSURE_MEMO_MAX_SESSIONS) {
    for (const id of bySession.keys()) {
      if (bySession.size < PRESSURE_MEMO_MAX_SESSIONS) break
      if (id !== session.id) bySession.delete(id)
    }
  }
  bySession.set(session.id, { seq: session.seq, state })
  return state
}

/** Current usage for `session`, via token-meter's contextPressure projection. */
export function usageOf(ctx, session) {
  const projections = ctx.get('sessionProjections')
  if (!projections) return { available: false }
  return summarizeContextUsage(pressureStateOf(projections, session))
}
