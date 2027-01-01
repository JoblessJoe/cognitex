import { defineTool } from '@deepseek-ai/dsh-tools'
import { CURATE_MAX_IDS } from '../masking/curate-ids.js'

const CURATE_DESCRIPTION =
  'Drop tool outputs you have just finished using, right now, to free context mid-task. Use it '
  + 'immediately after a large tool result (a long read, a big diff, verbose bash output) whose '
  + 'content you no longer need verbatim, so the freed space is available for the next step '
  + 'instead of waiting for a compaction boundary. Pass the recall ids (the numbers from the '
  + '"[cognitex: … Call recall_output with id \\"N\\" …]" markers) of the outputs to drop. '
  + 'Do NOT use it for results you are still working on, and do NOT use it as a substitute for '
  + 'compact_now at a task boundary — compact_now is for summarizing old history, curate is for '
  + 'hiding a specific output you are done with. Small outputs are skipped automatically: each '
  + 'drop must be large enough that freeing it is worth the one-time prompt-cache re-prefill, so '
  + 'curating a handful of tiny results is a no-op. Dropped outputs stay recallable via '
  + 'recall_output.'

/** One-line, phone-friendly curate result. */
function renderCurate(value) {
  const ids = value.recallIds.length > 0 ? ` (recall ids: ${value.recallIds.join(', ')})` : ''
  const head = value.dropped > 0
    ? `Curated: dropped ${value.dropped} output(s), ~${value.tokensSaved.toLocaleString()} tokens freed${ids}.`
    : 'Curated: nothing dropped.'
  if (value.skipped.length === 0) return head
  const skipped = value.skipped.map(s => `${s.id}: ${s.reason}`).join('; ')
  return `${head} Skipped ${value.skipped.length}: ${skipped}.`
}

/** Registers `curate`: the model drops tool outputs it has finished with, right now. */
export function registerCurateTool(runtime) {
  runtime.ctx.tools.register(defineTool({
    name: 'curate',
    description: CURATE_DESCRIPTION,
    parameters: {
      ids: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        // The per-call cap is enforced at runtime by splitCurateIds (the value
        // schema DSL does not support minItems/maxItems, so the limit lives in
        // the description, not the schema).
        description: `Recall ids to drop now — the numbers from the "[cognitex: … Call recall_output with id \\"N\\" …]" markers already visible in context (at most ${CURATE_MAX_IDS} per call; extras are reported back, not dropped silently).`,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          dropped: { type: 'integer', required: true },
          skipped: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                reason: { type: 'string', required: true },
              },
            },
          },
          tokensSaved: { type: 'integer', required: true },
          recallIds: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderCurate(value) }],
    },
    async execute(args, exec) {
      if (!exec.agent) throw new Error('curate requires an owning agent session')
      return runtime.masker.curate(exec.agent, args)
    },
  }))
}
