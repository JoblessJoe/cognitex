import { toolCallsById, toolNameForCalls } from './tool-calls.js'
import { isMaskedMessage, textChars } from './mask-markers.js'
import { weightForName } from './mask-defaults.js'

/**
 * Tool results on the current surface that are at least `afterSteps` model
 * steps old and big enough to be worth masking. T5: ordered cheapest-to-restore
 * first — (re-obtainability weight DESC, then size DESC, then oldest first) —
 * so a `read` is hidden before an equally large `bash` that may be
 * unreproducible. Tools on `neverMask` are never candidates. Age counts the
 * `assistant/message` nodes after a result: each model step lands one.
 * @param {any} session - `{ surface: { nodes }, eventAt(seq), deriveEventMessage(event) }`.
 * @param {{ afterSteps: number, minChars: number, neverMask?: string[],
 *   afterStepsByName?: Record<string, number>, weightBonus?: Record<string, number> }} options
 *   `afterStepsByName`/`weightBonus` are the T6 adaptive per-class overrides.
 * @returns {{ seq: number, event: any, message: any, chars: number, weight: number }[]}
 */
export function staleToolResults(session, {
  afterSteps, minChars, neverMask, afterStepsByName, weightBonus,
}) {
  const excluded = new Set(neverMask ?? [])
  const calls = toolCallsById(session)
  const nodes = [...session.surface.nodes]
  const found = []
  let laterSteps = 0
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const event = session.eventAt(nodes[i])
    if (event === undefined) continue
    if (event.type === 'assistant/message') {
      laterSteps += 1
      continue
    }
    if (event.type !== 'tool/result') continue
    const message = session.deriveEventMessage(event)
    if (!message || !Array.isArray(message.content) || isMaskedMessage(message, event, session)) continue
    const name = toolNameForCalls(calls, message)
    if (name !== undefined && excluded.has(name)) continue
    // T6: a recalled-often class is kept visible longer (its age gate is raised).
    const gate = name !== undefined && afterStepsByName?.[name] !== undefined
      ? afterStepsByName[name]
      : afterSteps
    if (laterSteps < gate) continue
    const chars = textChars(message.content)
    if (chars < minChars) continue
    const bonus = name !== undefined ? (weightBonus?.[name] ?? 0) : 0
    found.push({ seq: nodes[i], event, message, chars, name, weight: weightForName(name) + bonus })
  }
  // Cheapest to restore first (weight DESC); within a weight, the bigger result
  // frees more for the same re-obtain cost (chars DESC); oldest first in ties
  // (seq ASC) so the batch stays stable and cache-friendly.
  found.sort((a, b) => b.weight - a.weight || b.chars - a.chars || a.seq - b.seq)
  return found
}

/**
 * The biggest tool results still visible on the surface, largest first — the
 * ids a model can hand to `curate` (it cannot see an id until a result is
 * masked, so `context_status` surfaces them). No age gate: "consumed or not"
 * is the model's call; this only names candidates.
 * @param {any} session
 * @param {{ n?: number, minChars: number, neverMask?: string[] }} options
 * @returns {{ id: string, name?: string, tokens: number }[]}
 */
export function biggestVisible(session, { n = 3, minChars, neverMask }) {
  return staleToolResults(session, { afterSteps: 0, minChars, neverMask })
    .sort((a, b) => b.chars - a.chars || a.seq - b.seq)
    .slice(0, n)
    // ponytail: chars/4 estimate; swap for the token meter if it drifts.
    .map(c => ({ id: String(c.seq), name: c.name, tokens: Math.round(c.chars / 4) }))
}
