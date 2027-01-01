/**
 * Per-agent stall tracker. Progress = the completed-todo count going UP.
 * A count that stops moving for `stallSteps` steps trips the stall flag (once,
 * until progress resumes). Mirrors safe-point.js's finishedStep rule.
 */
export function createStallTracker({ stallSteps = 8 } = {}) {
  let lastCompleted = 0
  let lastProgressStep = null
  let lastStep = 0
  let tripped = false
  return {
    /** @param {number} completed @param {number} step */
    observe(completed, step) {
      lastStep = step
      if (lastProgressStep === null) lastProgressStep = step // baseline: first observation
      if (completed > lastCompleted) {
        lastCompleted = completed
        lastProgressStep = step
        tripped = false
        return false
      }
      if (!tripped && step - lastProgressStep >= stallSteps) tripped = true
      return tripped
    },
    get tripped() { return tripped },
    /** Steps since the last completed-count increase (0 when not tripped). */
    get stalledSteps() { return tripped ? lastStep - lastProgressStep : 0 },
  }
}