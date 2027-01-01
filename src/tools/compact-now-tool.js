import { defineTool } from '@deepseek-ai/dsh-tools'
import { compactAgent, compactionFor } from '../compaction/compact-agent.js'
import { rehydrationHint } from '../compaction/rehydration.js'
import { errData, record } from '../infra/ledger.js'
import { liveRecallIds } from '../masking/mask-markers.js'

const DESCRIPTION =
  'Compact older conversation history, only when your current job is finished (e.g. a todo '
  + 'item just completed, nothing in progress) AND usage is high: roughly 65% of the window or '
  + 'more, or a reminder told you to. Do NOT call it at low or moderate usage — context is '
  + 'useful, and a summary loses detail you may still need (goals, exact paths, rules). '
  + 'Never mid-edit or with unfinished work. Exception: if the very next step is huge (a big '
  + 'file read, a subagent dispatch) and clearly will not fit in the room left, compact first. '
  + 'Call context_status first if unsure. It no-ops if there is not enough history to compact.'

/** Registers `compact_now`: the model-callable, voluntary compaction. */
export function registerCompactNowTool(runtime) {
  const { ctx, anchorHooks } = runtime
  ctx.tools.register(defineTool({
    name: 'compact_now',
    description: DESCRIPTION,
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          compacted: { type: 'boolean', required: true },
          shadowedCount: { type: 'integer' },
          shadowedTokenCount: { type: 'integer' },
          recallIds: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.compacted
          ? `Compacted ${value.shadowedCount} history items (~${value.shadowedTokenCount} tokens). ${rehydrationHint(value.recallIds)}`
          : 'Not enough compactable history yet.',
      }],
    },
    async execute(_args, exec) {
      if (!exec.agent) {
        throw new Error('compact_now requires an owning agent session')
      }
      const compaction = compactionFor(ctx, exec.agent)
      if (!compaction) {
        throw new Error('compact_now: no compaction service is configured for this agent')
      }
      try {
        const result = await compactAgent(ctx, compaction, exec.agent, exec.signal, undefined, 'compact_now')
        if (result.compacted) anchorHooks.compacted(exec.agent)
        // T4: after a successful compaction, tell the model what it can still
        // recall — the ids of results still masked on the surface (append-only,
        // cache-safe; the summary prompt itself is owned by the engine).
        return { ...result, recallIds: result.compacted ? liveRecallIds(exec.agent.session) : [] }
      } catch (error) {
        record(exec.agent.session, 'error', errData('compact_now', error))
        throw new Error(`compact_now: compaction failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    },
  }))
}
