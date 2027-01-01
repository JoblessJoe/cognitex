/**
 * Automatic safe-point compaction: the plugin's answer to "local models
 * rarely call compact_now on their own". Instead of waiting for the model to
 * decide, the plugin treats "a todo item just flipped to completed" as the
 * safe boundary and compacts before the next step whenever usage is already
 * past `ratio` of the context window — below core's own 90% backstop
 * (thresholdRatio), which fires wherever the step happens to land.
 *
 * Pure helpers only; safe-point-hooks.js and pre-step-hook.js wire them to `tools/post-execute` and
 * `agent/pre-step`.
 */

/** Default usage fraction at which a finished todo item triggers compaction. */
export const DEFAULT_SAFE_POINT_RATIO = 0.65

/** Default usage fraction at which ANY step compacts (no safe point needed). */
export const HARD_BACKSTOP_RATIO = 0.85

/**
 * Number of completed items in a `todo_write` argument list (0 on bad input).
 * @param {unknown} args
 */
export function completedCount(args) {
  const todos = args !== null && typeof args === 'object' ? /** @type {any} */ (args).todos : undefined
  return Array.isArray(todos) ? todos.filter(t => t?.status === 'completed').length : 0
}

/**
 * Whether a todo_write moved the completed count up (= a step just finished).
 * A count going down (new turn, rewritten list) only resets the baseline.
 * @param {number | undefined} before - completed count from this agent's previous todo_write.
 * @param {number} after
 */
export function finishedStep(before, after) {
  return after > (before ?? 0)
}

/**
 * Whether usage is high enough to compact at a safe point.
 * @param {{ available: boolean, percentUsed?: number }} usage - summarizeContextUsage() output.
 * @param {number} ratio - 0..1
 */
export function overSafePointRatio(usage, ratio) {
  return usage.available && usage.percentUsed !== undefined && usage.percentUsed >= ratio * 100
}

/** Above this usage fraction a compaction is never skipped (cooldown / low-gain do not apply). */
export const ABSOLUTE_BACKSTOP_RATIO = 0.95
/** Defaults: steps between two compactions of one session, and the least a compaction must free (share of window). */
export const COMPACTION_COOLDOWN_DEFAULTS = { steps: 6, minGain: 0.10 }
const GATE_MAX_SESSIONS = 512

/**
 * Per-session compaction thrash guard. Counts the pre-steps it sees itself
 * (core's `step` may restart each turn), remembers when the last compaction
 * happened and how much it freed.
 * @returns {{ tick(id: string): number, check(id: string, percentUsed: number, cfg?: { steps?: number, minGain?: number }): { skip: false } | { skip: true, reason: 'cooldown' | 'low-gain', sinceLast: number, lastGain: number }, done(id: string, gain: number): void }}
 */
export function createCompactionGate() {
  const state = new Map() // id -> { n, last?: { at, gain } }; delete+set keeps it LRU
  const touch = id => {
    const s = state.get(id) ?? { n: 0 }
    state.delete(id)
    state.set(id, s)
    if (state.size > GATE_MAX_SESSIONS) state.delete(state.keys().next().value)
    return s
  }
  return {
    tick: id => ++touch(id).n,
    check(id, percentUsed, cfg = {}) {
      const { steps, minGain } = { ...COMPACTION_COOLDOWN_DEFAULTS, ...cfg }
      const { n, last } = touch(id)
      if (!last || percentUsed >= ABSOLUTE_BACKSTOP_RATIO * 100) return { skip: false }
      const sinceLast = n - last.at
      if (sinceLast < steps) return { skip: true, reason: 'cooldown', sinceLast, lastGain: last.gain }
      // ponytail: low-gain holds off for 4x the cooldown, not forever; the caller is still over its ratio here.
      if (last.gain < minGain && sinceLast < steps * 4) return { skip: true, reason: 'low-gain', sinceLast, lastGain: last.gain }
      return { skip: false }
    },
    done(id, gain) {
      const s = touch(id)
      s.last = { at: s.n, gain }
    },
    // A failed compaction (e.g. "summary is not smaller") must back off like a useless one,
    // or every safe point wastes a summarizer call and queues another failure notice.
    failed(id) {
      const s = touch(id)
      s.last = { at: s.n, gain: 0, failed: true }
    },
  }
}
