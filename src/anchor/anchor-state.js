/** Per-agent anchor bookkeeping (module-scoped, so it survives a settings remount): step, usage, goal fragment, stall tracker, injection steps. */
export const anchorState = new WeakMap() // agent -> { step, lastPercent, compactedFlag, goalFragment, stall, lastInjectStep, lastStallInject, lastCompleted }

/**
 * A usage drop caused by our own masking/curate is not a compaction: move the
 * anchor's last-seen percent down so the >15-point drop heuristic (anchorInjection)
 * does not read it as one (false anchor re-injection and a false "goal LOST" notice).
 */
export function absorbUsageDrop(agent, percent) {
  const st = anchorState.get(agent)
  if (st && typeof percent === 'number') st.lastPercent = percent
}
