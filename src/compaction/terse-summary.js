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

import { record, sha256 } from '../infra/ledger.js'

/** Name of the instruction variant this plugin sends instead of the core one. */
export const TERSE_VARIANT = 'terse-v1'

/** Marker that identifies the core instruction as the final user message. */
export const CORE_INSTRUCTION_MARKER = 'You are now acting as a compaction engine for this AI coding assistant.'

const SUMMARY_OPEN_TAG = '<compacted-summary>'

/** The terse replacement instruction (proposal edits 1-3 applied). */
export const TERSE_COMPACTION_INSTRUCTION = [
  'You are now acting as a compaction engine for this AI coding assistant. Output TEXT ONLY: never call a tool, never continue the task. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.',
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
  '- Reply in the language of the conversation, in concise engineering prose. Keep exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments copy-only (never translate them).',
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
/** @type {WeakMap<object, { enabled: boolean, original: Function, wrapper: Function }>} llm service -> live switch + restore info */
const installed = new WeakMap()
export function installTerseSummarizer(ctx, enabled = true) {
  const llm = ctx.get?.('llm') ?? ctx.llm
  if (llm === null || typeof llm !== 'object' || typeof llm.stream !== 'function') return false
  const existing = installed.get(llm)
  if (existing) {
    existing.enabled = enabled
    return false
  }
  const original = llm.stream
  const bound = original.bind(llm)
  const state = { enabled, original, wrapper: undefined }
  installed.set(llm, state)
  llm.stream = state.wrapper = options => {
    if (state.enabled) noteCompactionRequest(options)
    const out = state.enabled ? swapTerseInstruction(options) : options
    if (options?.purpose === 'compaction') {
      // Every compaction request is ledgered: swapped (with the hash of the
      // instruction actually sent), left alone because the marker no longer
      // matches, or left alone because the swap is switched off.
      const reason = !state.enabled ? 'disabled' : out !== options ? 'swapped' : 'marker-unmatched'
      record(null, 'terse-swap', {
        reason, variant: reason === 'swapped' ? TERSE_VARIANT : 'core',
        ...(reason === 'swapped' ? { instructionSha256: sha256(TERSE_COMPACTION_INSTRUCTION), instructionChars: TERSE_COMPACTION_INSTRUCTION.length } : {}),
      })
    }
    return bound(out)
  }
  return true
}

/**
 * Put the original `llm.stream` back (plugin dispose). Leaves it alone when
 * someone else wrapped on top of ours since: restoring then would drop theirs.
 * @returns {boolean} true when the original was restored.
 */
export function uninstallTerseSummarizer(ctx) {
  const llm = ctx.get?.('llm') ?? ctx.llm
  const state = llm && typeof llm === 'object' ? installed.get(llm) : undefined
  if (!state) return false
  installed.delete(llm)
  if (llm.stream !== state.wrapper) {
    record(null, 'terse-summary', { reason: 'uninstall-skipped-foreign-wrapper' })
    return false
  }
  llm.stream = state.original
  record(null, 'terse-summary', { reason: 'uninstalled' })
  return true
}

/**
 * W10 canary (REVIEW-2026-12-16): if core ever rewords
 * CORE_INSTRUCTION_MARKER, `swapTerseInstruction` silently stops matching and
 * summaries quietly revert to the verbose instruction — no error, no log,
 * same silent-death class as the agent/request hook (W1). Every compaction
 * request that did NOT match the marker is counted; the plugin can ask
 * `terseCanaryState()` whether the swap is still alive.
 * @type {{ compactionRequests: number, unmatched: number, warned: boolean } | null}
 */
let canary = null
export function terseCanaryState() {
  if (!canary) canary = { compactionRequests: 0, unmatched: 0, warned: false }
  return canary
}

function noteCompactionRequest(options) {
  if (options === null || typeof options !== 'object' || options.purpose !== 'compaction') return
  const messages = Array.isArray(options.messages) ? options.messages : []
  const last = messages[messages.length - 1]
  // Known compaction path = the core summarizer shape: replayed conversation
  // + a FINAL user message. Any other `purpose: 'compaction'` call is not ours
  // to judge; it is ledgered, never counted toward the canary.
  if (!last || typeof last !== 'object' || last.role !== 'user') {
    record(null, 'terse-swap', { reason: 'not-summarizer-shape' })
    return
  }
  const state = terseCanaryState()
  state.compactionRequests += 1
  const text = last && typeof last === 'object'
    ? (typeof last.content === 'string'
        ? last.content
        : Array.isArray(last.content) ? last.content.filter(b => b?.type === 'text').map(b => b.text).join('') : '')
    : ''
  if (!text.startsWith(CORE_INSTRUCTION_MARKER)) state.unmatched += 1
}

/**
 * W10: the one-line check the plugin calls from its pre-step housekeeping —
 * warn ONCE when compaction requests are flowing but none matched the marker
 * (the instruction text changed upstream and the terse swap is dead).
 * Pure; terse-summary-hook.js wires the warn. `readState` is injectable for tests.
 * @param {{ threshold?: number, warn: () => void, readState?: () => { compactionRequests: number, unmatched: number, warned: boolean } }} deps
 * @returns {boolean} true when the warning was just emitted.
 */
export function createTerseCanary({ threshold = 4, warn, readState = terseCanaryState }) {
  return {
    check() {
      const state = readState()
      if (state.warned || state.compactionRequests < threshold) return false
      if (state.unmatched < state.compactionRequests) return false // some matched: alive
      state.warned = true
      warn()
      return true
    },
  }
}