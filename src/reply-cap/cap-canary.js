/**
 * Canary for the deprecated `agent/request` hook (BUGS.md 2026-12-10).
 *
 * The reply-reserve cap rides a hook dsh has deprecated with NO sanctioned
 * replacement for per-request control overrides — and dsh does not error on
 * listeners for removed events. If core ever drops the hook, the cap dies
 * silently and compaction-basic's trigger math silently changes (the
 * "~33% compaction" bug comes back with no signal). Every step issues
 * exactly one request, so `threshold` steps with zero hook fires means the
 * hook is dead: warn once. Pure; reply-cap-hook.js wires the counters.
 * @param {{ threshold?: number, warn: () => void }} deps
 */
export function createCapCanary({ threshold = 8, warn }) {
  let steps = 0
  let fires = 0
  let warned = false
  return {
    noteStep() { steps += 1 },
    noteFire() { fires += 1 },
    /** @returns {boolean} true when the warning was just emitted. */
    check() {
      if (warned || steps < threshold || fires > 0) return false
      warned = true
      warn()
      return true
    },
  }
}
