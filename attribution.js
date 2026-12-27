/**
 * attribution.js — label harness-injected user-role blocks so weak local
 * models stop reading repeated harness injections as user messages.
 *
 * dsh delivers many things as `role: user` session records: agent
 * instructions (re-injected in full after every compaction), runtime-context
 * snapshots, skill-catalog updates, time context, subagent results
 * (`agent-message` / `subagent-settled`), compaction checkpoints, restart
 * wakes, schedule deliveries, ... The same block can appear many times in a
 * long conversation (measured: up to 10 copies in one findig session). A
 * model without a strong attribution prior reads the repetition literally —
 * "The user has sent the same message for the 5th time" — and derails; the
 * count even self-amplifies as the model re-reads its own earlier reasoning
 * claiming the resend. Observed verbatim across 7+ sessions
 * (BUGS.md 2026-12-22; the 2026-12-12 fix e78c915 only covered the task
 * anchor's own injection).
 *
 * Fix: prefix every non-user-authored user-role block with one line naming
 * the injecting source:
 *   [harness-injected system notice — source: agent-instructions; NOT sent by the user]
 * The message's `source` object is preserved (plugins match on `source.kind`
 * — e.g. agent-instructions' baseline detection — so nothing downstream
 * breaks); only the model-visible text gains the label. Replaced copies are
 * model-only, exactly like masking's: the durable log keeps the originals.
 */

/** Source kinds whose text is genuinely the user's own. */
const USER_AUTHORED_SOURCES = new Set([
  'user',                // direct user message; also the source kind of web/RPC
                         // turns (the 'user-rpc' event key carries kind 'user')
  'user-rpc',            // defensive: some producers may emit this kind directly
  'user-approval',       // the user's answer to an approval prompt
  'user-question-reply', // the user's answer to ask_user_question
  'schedule',            // a prompt the user authored, delivered by the scheduler
])

/** Marker shared with cognitex's task-anchor framing — prevents double-framing. */
export const NOT_FROM_USER_MARKER = 'NOT sent by the user'

/** @param {unknown} content - a dsh message content block array (bare strings tolerated) */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(b => b && b.type === 'text' && typeof b.text === 'string')
    .map(b => b.text)
    .join('')
}

/** Content blocks of a message; a bare string is wrapped (2026-12-27 review). */
function blocksOf(content) {
  if (Array.isArray(content)) return content
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  return []
}

/**
 * Whether one dsh message is a harness injection needing an attribution label.
 * User-authored kinds, source-less messages (treated as the user's), other
 * roles, and text already framed on its FIRST LINE are all skipped.
 * @param {any} message - a dsh message (UserMessage when role is 'user')
 */
export function needsNoticeLabel(message) {
  if (!message || message.role !== 'user') return false
  const kind = message.source?.kind
  if (kind === undefined || USER_AUTHORED_SOURCES.has(kind)) return false
  const text = textOf(message.content)
  if (text.length === 0) return false
  // Idempotence checks the FIRST LINE only: this label and the task anchor's
  // frame both live there. A body-only match is content that merely QUOTES
  // the marker — e.g. the memory index inside every agent-instructions
  // baseline quotes this very prefix — and skipping those left the
  // most-repeated injection class unlabeled (measured live 2026-12-22:
  // agent-instructions repl=0 while runtime-context got labeled fine).
  const firstLine = text.split('\n', 1)[0]
  return !firstLine.includes(NOT_FROM_USER_MARKER)
}

/**
 * The one-line attribution prefix. Names the injecting plugin/source, so the
 * model can tell WHICH mechanism produced the block.
 * @param {string | undefined} kind - message.source.kind
 */
export function noticePrefix(kind) {
  return `[harness-injected system notice — source: ${kind ?? 'unknown'}; ${NOT_FROM_USER_MARKER}]\n\n`
}

/**
 * A labeled copy of a harness-injected message: the prefix rides as its own
 * leading text block; source identity, images and all other blocks are
 * preserved. Messages that do not need labeling pass through unchanged.
 * @param {any} message
 * @param {(init: any) => any} makeUserMessage - createUserMessage from dsh-llm
 */
export function labelMessage(message, makeUserMessage) {
  if (!needsNoticeLabel(message)) return message
  return makeUserMessage({
    content: [{ type: 'text', text: noticePrefix(message.source?.kind) }, ...blocksOf(message.content)],
    source: message.source,
  })
}

/**
 * Label every unlabeled harness-injection user message currently on the
 * session's model-visible surface: pre-fix history, post-compaction
 * checkpoints, and runtime-context snapshots appended outside decision
 * messages. Each is shadowed by a labeled replacement copy (the same
 * surface-replace masking uses); the durable log keeps the originals, and a
 * second pass replaces nothing (the labeled copy already carries the marker).
 * @param {any} session - live dsh session (`surface.nodes`, `eventAt`, `append`)
 * @param {(init: any) => any} makeUserMessage - createUserMessage from dsh-llm
 * @returns {number} how many nodes were replaced
 */
export function labelSurfaceInjections(session, makeUserMessage) {
  let replaced = 0
  for (const seq of [...session.surface.nodes]) {
    const event = session.eventAt(seq)
    if (event?.type !== 'user/message') continue
    const message = event.data
    if (!needsNoticeLabel(message)) continue
    // dsh's session format rejects any non-append event sourced `compact-checkpoint`
    // outside an open compaction: replacing one corrupts the stored log.
    if (message.source?.kind === 'compact-checkpoint') continue
    const labeled = labelMessage(message, makeUserMessage)
    session.append('user/message', labeled, {
      surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
      sourceEventSeqs: [seq],
    })
    replaced++
  }
  return replaced
}
