/** Source kinds that are harness-injected, not the human's actual message. */
const SYNTHETIC_SOURCES = new Set([
  'agent-instructions', 'repeat-tool-reminder', 'tool-compact-now',
  'time-context',       // dsh time-context plugin: "Time sampled while preparing turn..."
  'session-reference',  // dsh session-reference plugin
  'tmux-context',       // dsh tmux-context plugin
  'cognitex-anchor',    // our own post-compaction injection: never the goal (REVIEW-2026-12-16 B3)
])

/**
 * Compaction checkpoints arrive as ordinary user messages whose first text
 * block opens with this framing (compaction-basic CHECKPOINT_PREAMBLE). They
 * are harness-injected too — and a checkpoint must never become the anchor's
 * "goal", or the anchor paraphrases the paraphrase.
 */
export const CHECKPOINT_MARKER = 'This is an automatically generated checkpoint'

/**
 * The structural source kind dsh puts on a concrete compaction checkpoint
 * (`@deepseek-ai/dsh-compaction`'s `compact-checkpoint` marker). Checked
 * BEFORE the text framing, which a prompt rewording could change.
 */
export const CHECKPOINT_SOURCE_KIND = 'compact-checkpoint'

/** The source kind dsh puts on a real human prompt (sdk/server.ts). */
export const HUMAN_SOURCE_KIND = 'user'

/**
 * The first human user message's text on the session surface — the goal.
 * Resolution order:
 *   1. a message whose source kind is `user` (what current dsh puts on human
 *      prompts) — an allowlist, strictly safer than a denylist of every
 *      synthetic kind other plugins might add;
 *   2. otherwise the first message that is not a known synthetic baseline
 *      (sessions from older dsh, which did not tag sources);
 *   3. otherwise the first synthetic message (last resort, old behaviour).
 * Compaction checkpoints are skipped structurally (source kind) and by text
 * framing, and are never the goal — not even as the last resort.
 * @param {{ surface: { nodes: Iterable<number> }, eventAt: (s:number)=>any, deriveEventMessage: (e:any)=>any }} session
 * @returns {string | null}
 */
export function firstUserText(session) {
  /** @type {string | null} */
  let fallback = null
  /** @type {string | null} */
  let firstNonSynthetic = null
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (event?.type !== 'user/message') continue
    const message = session.deriveEventMessage(event)
    if (!message || !Array.isArray(message.content)) continue
    const text = message.content
      .filter(b => b?.type === 'text' && typeof b.text === 'string')
      .map(b => b.text).join('\n').trim()
    if (!text) continue
    const kind = message.source?.kind
    // Compaction checkpoints are never the goal, even as a fallback.
    if (kind === CHECKPOINT_SOURCE_KIND || text.startsWith(CHECKPOINT_MARKER)) continue
    // Our own anchor injections are never the goal — not even as the last
    // resort: an anchor injection IS a (truncated, one-lined) paraphrase of
    // the goal, and capturing it would recreate the paraphrase-of-the-
    // paraphrase failure the anchor exists to prevent (REVIEW-2026-12-16 B3).
    if (kind === 'cognitex-anchor') continue
    // Allowlist: an explicitly human message is the goal, full stop.
    if (kind === HUMAN_SOURCE_KIND) return text
    const synthetic = (kind !== undefined && SYNTHETIC_SOURCES.has(kind)) || message.source?.baseline === true
    if (synthetic) {
      if (fallback === null) fallback = text
      continue
    }
    if (firstNonSynthetic === null) firstNonSynthetic = text
  }
  return firstNonSynthetic ?? fallback
}

/**
 * The most recent HUMAN message (source kind `user`) with its seq, or null.
 * Sessions from old dsh that do not tag sources never match: no redirect
 * detection there (the first-message goal simply stays).
 * @returns {{ seq: number, text: string } | null}
 */
export function latestHumanMessage(session) {
  let found = null
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (event?.type !== 'user/message') continue
    const message = session.deriveEventMessage(event)
    if (message?.source?.kind !== HUMAN_SOURCE_KIND || !Array.isArray(message.content)) continue
    const text = message.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n').trim()
    if (text && !text.startsWith(CHECKPOINT_MARKER)) found = { seq, text }
  }
  return found
}

// ponytail: keyword rule, English only; upgrade to a model-free classifier if it misfires.
const REDIRECT_RE = /\b(instead|new task|never ?mind|forget (that|it|this|about)|scrap (that|this)|change of plan|switch to|different (task|thing)|stop (that|this|doing)|let'?s (now )?(do|work on|move on))\b/i

/**
 * Is a NEW human message a goal change? Deterministic: explicit redirect
 * words, or every todo already completed (the old plan is done, so the next
 * message starts new work).
 */
export function isRedirect(text, todos) {
  if (REDIRECT_RE.test(String(text ?? ''))) return true
  return Array.isArray(todos) && todos.length > 0 && todos.every(t => t?.status === 'completed')
}

/** A stored goal that IS a checkpoint preamble (leading, not merely mentioning the phrase). */
export function isCheckpointGoal(goal) {
  return String(goal ?? '').trimStart().startsWith(CHECKPOINT_MARKER)
}

