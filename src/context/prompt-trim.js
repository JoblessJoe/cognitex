/**
 * System-prompt trimming, through dsh's `system-prompt/assemble` waterfall.
 *
 * Sections are the named prompt blocks (persona, per-tool guidance such as
 * the bash or read instructions, plan policy, ...); contexts are dynamic
 * blocks such as AGENTS.md. Both are resent with every request, so on a
 * small window they cost room on every single step. Tool *schemas* stay
 * provider-owned in dsh and cannot be edited here; whole tools can still be
 * hidden (index.js, `hideTools`).
 *
 * Nothing is trimmed by default. A cut always says what was cut, so nothing
 * disappears silently.
 */

/**
 * @param {{ sections: any[], contexts: any[] }} assembly
 * @param {{ dropSections?: string[], sections?: Record<string, string>, maxSectionChars?: number | false, maxContextChars?: number | false }} options
 * @returns the transformed assembly (new object; input untouched).
 */
export function trimAssembly(assembly, options) {
  const drop = new Set(options.dropSections ?? [])
  const replace = options.sections ?? {}
  const cut = (entry, max, kind) => {
    // `prompt` config is not in the zod schema (extra keys stay legal), so a
    // mistyped value (true, {}, a string) reaches here unvalidated. Only a
    // real number cuts; anything else leaves the entry alone instead of
    // silently slicing to a garbage length (2026-12-27 review). Booleans are
    // rejected explicitly: Number(true) === 1 would cut to one character.
    if (typeof max !== 'number' || !Number.isFinite(max) || max <= 0 || entry.text.length <= max) return entry
    const limit = max
    return {
      ...entry,
      text: `${entry.text.slice(0, limit).trimEnd()}\n[cognitex: ${kind} "${entry.name}" cut here to save `
        + `context; ${(entry.text.length - limit).toLocaleString('en-US')} more characters not shown.]`,
    }
  }
  return {
    ...assembly,
    sections: assembly.sections
      .filter(s => !drop.has(s.name))
      .map(s => (Object.hasOwn(replace, s.name) ? { ...s, text: replace[s.name] } : cut(s, options.maxSectionChars, 'section'))),
    contexts: assembly.contexts.map(c => cut(c, options.maxContextChars, 'context')),
  }
}

/** One-line size report, so the user can find section names worth trimming. */
export function describeAssembly(assembly) {
  const part = e => `${e.name}=${e.text.length}`
  return `sections: ${assembly.sections.map(part).join(', ') || '(none)'}; `
    + `contexts: ${assembly.contexts.map(part).join(', ') || '(none)'} (characters)`
}

/**
 * T7: the compaction-guidance section. The dsh summarizer replays the
 * conversation's own system prompt verbatim (packages/compaction/
 * compaction-basic/src/summarizer.ts), so a section like this steers the
 * summary. It is phrased strictly as conditional ("If you are asked to
 * summarize…") so it does not affect normal work, and it is appended AFTER
 * `trimAssembly` runs, so no `prompt.trim` config can cut it.
 */
export const SUMMARY_HINTS_SECTION_NAME = 'cognitex: compaction guidance'

/**
 * Default guidance text. Keeps derived, non-re-observable state; drops
 * re-derivable payload — the flip a local model needs (Claude Code rehydration
 * practice, ETH arXiv:2602.11988).
 *
 * The goal clause is deliberately the FIRST and strongest instruction: the
 * summarizer is the weak session model itself, and paraphrasing away the
 * original goal / the reason the task exists is exactly what makes a long
 * agent drift. "Quote, do not paraphrase" and "with the rationale" are the
 * two protections that survive a small-model summarizer best. This is
 * defense-in-depth only — the durable guarantee is the anchor file (anchor-file-render.js),
 * which lives outside the conversation the summarizer rewrites.
 */
export const DEFAULT_SUMMARY_HINTS =
  'If you are asked to summarize this conversation: preserve (1) the user\'s ORIGINAL goal VERBATIM from their first message — quote it, do not paraphrase — together with the reason the task exists, '
  + '(2) the current task state, todo status, and the single next action, '
  + '(3) exact file paths and line references being worked on, '
  + '(4) explicit user decisions and corrections, WITH the rationale for any direction-changing choice, '
  + '(5) open questions and unresolved errors, (6) recall ids of masked outputs still needed, '
  + '(7) if a "[task anchor]" message appears in the conversation, restate its Goal and Current step in the checkpoint. '
  + 'Drop re-derivable payloads (raw tool output, code listings that are in files).'

/**
 * Append the compaction-guidance section to an assembly, replacing any
 * existing one (the hook runs on every request). Pure; input untouched.
 * @param {{ sections: any[], contexts: any[] }} assembly
 * @param {string} text the guidance text to inject
 */
export function withSummaryHints(assembly, text) {
  const rest = assembly.sections.filter(s => s.name !== SUMMARY_HINTS_SECTION_NAME)
  // DSH >= 0.3.0 requires a finite `order` on every assembled section (system-prompt/admission.ts
  // copies it into the logged system/message; undefined there fails the strict JSON snapshot,
  // issue #3). Sort last. 0.2.x sections have no order, so add none there.
  const orders = rest.map(s => s.order).filter(Number.isFinite)
  const order = orders.length ? { order: Math.max(...orders) + 1 } : {}
  return { ...assembly, sections: [...rest, { name: SUMMARY_HINTS_SECTION_NAME, ...order, text }] }
}
