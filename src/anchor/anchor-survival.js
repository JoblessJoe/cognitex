import { ANCHOR_NOTICE } from './anchor-injection-text.js'

/**
 * True when some message on the surface still contains the goal fragment.
 * Skips the plugin's OWN anchor injections (`cognitex-anchor`) and compaction
 * checkpoints (`compact-checkpoint`): both contain or restate goal text by
 * construction, so counting them would make the survival check pass trivially
 * no matter how badly a summary paraphrased the goal (REVIEW-2026-12-16 B2).
 * @param {any} session
 * @param {string | null} fragment
 * @returns {boolean}
 */
export function goalSurvivedOnSurface(session, fragment) {
  if (!fragment) return true
  const needle = fragment.toLowerCase()
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (event === undefined) continue
    const message = session.deriveEventMessage(event)
    if (!message || !Array.isArray(message.content)) continue
    const kind = message.source?.kind
    if (kind === 'cognitex-anchor' || kind === 'compact-checkpoint') continue
    const text = message.content
      // Periodic/stall injections ride on tool results (no source kind of
      // their own), so also skip blocks that ARE an anchor injection.
      .filter(b => b?.type === 'text' && typeof b.text === 'string' && !b.text.startsWith(ANCHOR_NOTICE))
      .map(b => b.text).join(' ').toLowerCase()
    if (text.includes(needle)) return true
  }
  return false
}

/**
 * The text of the most recent compaction summary still on the surface (the
 * `<compacted-summary>` … `</compacted-summary>` block core's summarizer
 * frames its output with), or undefined when none is present. Pure.
 * @param {any} session
 * @returns {string | undefined}
 */
export function latestSummaryText(session) {
  for (const seq of [...session.surface.nodes].reverse()) {
    const event = session.eventAt(seq)
    if (event === undefined) continue
    const message = session.deriveEventMessage(event)
    if (!message || !Array.isArray(message.content)) continue
    const text = message.content
      .filter(b => b?.type === 'text' && typeof b.text === 'string')
      .map(b => b.text).join('\n')
    const open = text.lastIndexOf('<compacted-summary>')
    if (open === -1) continue
    const close = text.indexOf('</compacted-summary>', open)
    return close === -1 ? text.slice(open + '<compacted-summary>'.length) : text.slice(open + '<compacted-summary>'.length, close)
  }
  return undefined
}

/**
 * Survival check after a compaction (REVIEW-2026-12-16 F3): does the summary
 * still carry what must survive? Compaction summaries measurably drop task
 * constraints (arXiv 2610.31778: ~1/3 of rules gone after the FIRST summary,
 * growing with every compaction), and the goal fragment is the plugin's core
 * guarantee — so verify it, don't assume it. Pure; anchor-post-compaction.js wires the warn.
 *
 * The goal counts as SURVIVED when EITHER the summary still carries the
 * fragment OR any retained (non-checkpoint, non-anchor) message does: the
 * summary replaced the shadowed history, so it is exactly the thing worth
 * verifying. goalSurvivedOnSurface alone would over-report — it skips
 * compact-checkpoint messages by design (B2), so a PERFECT summary whose
 * shadowing removed the only other copy of the goal would still read as
 * "lost". Recall ids are checked against the summary text alone (the
 * rehydration hint in the anchor injection always re-lists live ids, so
 * nothing is ever truly unreachable). When no summary is found (compaction
 * flagged by the usage-drop heuristic but no frame on the surface), the goal
 * falls back to the retained-content check and the id check is skipped.
 * @param {{ session: any, fragment: string | null, liveIds: string[] }} input
 * @param {(session: any, fragment: string) => boolean} [survivedFn] - injectable for tests; defaults to goalSurvivedOnSurface.
 * @returns {{ ok: boolean, goalLost: boolean, idsLost: string[] }}
 */
export function checkSurvival({ session, fragment, liveIds = [] }, survivedFn = goalSurvivedOnSurface) {
  const summary = latestSummaryText(session)
  const needle = (summary ?? '').toLowerCase()
  let goalLost = false
  if (fragment) {
    const inSummary = summary !== undefined && needle.includes(fragment.toLowerCase())
    goalLost = !inSummary && !survivedFn(session, fragment)
  }
  const idsLost = summary === undefined ? [] : liveIds.filter(id => !needle.includes(`id "${id}"`))
  return { ok: !goalLost && idsLost.length === 0, goalLost, idsLost }
}
