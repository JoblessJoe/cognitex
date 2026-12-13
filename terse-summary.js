/**
 * Terse compaction instruction (SUMMARIZER-INSTRUCTION-PROPOSAL.md, 2026-12-12).
 *
 * The core `summarizeWithLlm` appends COMPACTION_INSTRUCTION as the FINAL user
 * message after the replayed conversation (cache-safe: everything before it is
 * a prefix of the last routed request). The instruction text is a module
 * constant in the core, so the swap happens at the llm seam: cognitex wraps
 * `ctx.llm.stream` once, and for `purpose === 'compaction'` requests whose last
 * user message is the core instruction, replaces it with this terse variant.
 * All envelope logic (target resolution, maxTokens, tools, purpose) stays core.
 *
 * Cache safety: only the tail message changes → prefix reuse intact.
 * The three edits (proposal §"Proposed text"): role line carries the hard
 * constraints up front, Critical Context demands running tallies, and numbers
 * are COPY-ONLY. Everything else stays byte-identical to the core text.
 */

/** Marker that identifies the core instruction as the final user message. */
export const CORE_INSTRUCTION_MARKER = 'You are now acting as a compaction engine for this AI coding assistant.'

const SUMMARY_OPEN_TAG = '<compacted-summary>'

/** The terse replacement instruction (proposal edits 1-3 applied). */
export const TERSE_COMPACTION_INSTRUCTION = [
  '- You are now acting as a compaction engine for this AI coding assistant. Output TEXT ONLY: never call a tool, never continue the task. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.',
  '',
  'Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.',
  '',
  '## Primary Request and Intent',
  "- [the user's original and evolving goals; quote verbatim where the exact wording matters]",
  '',
  '## Key Technical Concepts',
  '- [technologies, frameworks, patterns, and conventions in play]',
  '',
  '## Files and Code',
  '- [exact path: why it matters, key changes or snippets]',
  '',
  '## Errors and Fixes',
  '- [error: how it was resolved, plus any related user feedback]',
  '',
  '## Pending Jobs',
  '- [explicitly requested work not yet completed]',
  '',
  '## Current Work',
  '- [precisely what was in progress at this checkpoint]',
  '',
  '## Next Step',
  '- [the single next action, directly in line with the most recent request, or "(none)"]',
  '',
  '## Critical Context',
  '- [decisions and their rationale, constraints, user preferences, open questions, data needed to continue]',
  '- [running tallies that must survive: tests run and how many failed, files created/edited, goals completed vs pending. State them as explicit numbers, e.g. "tests: 12 run, 2 failed"]',
  '',
  'Rules:',
  '- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.',
  '- Numbers, IDs, versions, and counts are COPY-ONLY: copy them character-for-character from the conversation. Never round, reformat, or reconstruct them from memory.',
  '- Capture user feedback and explicit instructions faithfully, especially corrections.',
  '- Do NOT mention this summarization request or that the context was compacted.',
  '- Output only the checkpoint text: do not call any tool or take any other action.',
  `- If the conversation already contains a ${SUMMARY_OPEN_TAG} block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure.`,
].join('\n')

/**
 * Swap the core instruction for the terse one in a GenerateOptions-shaped
 * request, when it is a compaction call whose final user message is the core
 * instruction. Pure; returns the same object untouched when nothing matches.
 * @param {any} options - `ctx.llm.stream()` options.
 * @returns {any} options (possibly with a replaced final user message).
 */
export function swapTerseInstruction(options) {
  if (options === null || typeof options !== 'object' || options.purpose !== 'compaction') return options
  const messages = options.messages
  if (!Array.isArray(messages) || messages.length === 0) return options
  const last = messages[messages.length - 1]
  if (last === null || typeof last !== 'object' || last.role !== 'user') return options
  const text = typeof last.content === 'string'
    ? last.content
    : Array.isArray(last.content)
      ? last.content.filter(b => b?.type === 'text').map(b => b.text).join('')
      : ''
  if (!text.startsWith(CORE_INSTRUCTION_MARKER)) return options
  const content = typeof last.content === 'string'
    ? TERSE_COMPACTION_INSTRUCTION
    : [{ type: 'text', text: TERSE_COMPACTION_INSTRUCTION }]
  return { ...options, messages: [...messages.slice(0, -1), { ...last, content }] }
}

/**
 * Install the swap on `ctx.llm.stream` once per llm service. Idempotent.
 * Re-installing (a volatile settings remount calls this again) does NOT
 * double-wrap; it only updates the enabled flag, so `terseSummary: false`
 * takes effect on a live settings change without a restart.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {boolean} [enabled] - false keeps the wrapper but passes through.
 * @returns {boolean} true when the wrapper was newly installed.
 */
/** @type {WeakMap<object, { enabled: boolean }>} llm service -> live switch */
const installed = new WeakMap()
export function installTerseSummarizer(ctx, enabled = true) {
  const llm = ctx.get?.('llm') ?? ctx.llm
  if (llm === null || typeof llm !== 'object' || typeof llm.stream !== 'function') return false
  const existing = installed.get(llm)
  if (existing) {
    existing.enabled = enabled
    return false
  }
  const state = { enabled }
  installed.set(llm, state)
  const original = llm.stream.bind(llm)
  llm.stream = options => original(state.enabled ? swapTerseInstruction(options) : options)
  return true
}