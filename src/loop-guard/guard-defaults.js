export const LOOP_GUARD_DEFAULTS = {
  window: 15,          // how many recent calls to remember
  warnOn: 2,           // strikes before we warn (allow + steer)
  denyOn: 3,           // strikes before we deny
  errorRepeats: 3,     // consecutive failures of one call before we deny it
  alternationMin: 4,   // period-2 tail length that triggers the alternation warn
  // Tools never counted by any detector. A zero-parameter tool (like
  // `context_status`, whose own description tells the model to call it after
  // every finished step) is byte-identical on every call by construction, so
  // strike counting would deny it on the 3rd call of a window — the guard
  // would block the very tool that reports how full the context is.
  // (REVIEW-2026-12-16 B1.)
  ignoreTools: ['context_status'],
}
