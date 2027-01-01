import { defineTool } from '@deepseek-ai/dsh-tools'
import { DEFAULT_MAX_OUTPUT_TOKENS } from '../config/defaults.js'
import { record } from '../infra/ledger.js'
import { parseSeq, recallToolOutput } from '../masking/recall.js'
import { recallLog, saveRecallLogSnapshotThrottled } from '../state/recall-log.js'
import { usageOf } from '../state/pressure-state.js'

/** A recall page is never smaller than this, even in a full window (it would be useless otherwise). */
const RECALL_MIN_ROOM_CHARS = 2000

const RECALL_DESCRIPTION =
  'Get back the full original text of an older tool output that was hidden to save context. '
  + 'Hidden outputs show a short preview and a marker with an id; pass that id. Only call this '
  + 'when you actually need the hidden detail again — re-running a cheap command or re-reading '
  + 'a small file region is often better than restoring a huge output.'

/** Room the window can still take: free tokens minus the reply reserve, at ~3 chars/token. */
function recallRoomChars(runtime, session) {
  const usage = usageOf(runtime.ctx, session)
  const reserve = runtime.config.maxOutputTokens === false ? 0 : runtime.config.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS
  return usage.contextWindow !== undefined && usage.usedTokens !== undefined
    ? Math.max(RECALL_MIN_ROOM_CHARS, (usage.contextWindow - usage.usedTokens - reserve) * 3)
    : undefined
}

/**
 * T6: the recall log is the policy's only state. Count a recall only for
 * a result we actually masked (its id is in the log); an id that was never
 * hidden has nothing for the policy to learn from. The row's `session`
 * binding (2026-12-27 review) keeps another session recalling the same
 * bare seq number from bumping this class's count; unbound legacy rows
 * (pre-fix snapshots) still count.
 */
function countRecallInLog(result, args, sessionId) {
  const seq = result.seq !== undefined ? result.seq : parseSeq(args.id)
  if (seq === undefined || !recallLog.has(seq)) return
  const entry = recallLog.get(seq)
  if (entry.session !== undefined && entry.session !== sessionId) return
  // Re-insert so a just-read-back id is the freshest entry and survives
  // pruneRecallLog's eviction longest (LRU).
  recallLog.delete(seq)
  recallLog.set(seq, { ...entry, count: entry.count + 1 })
  saveRecallLogSnapshotThrottled()
}

/** Registers `recall_output`: get back the full text of a hidden tool output. */
export function registerRecallOutputTool(runtime) {
  runtime.ctx.tools.register(defineTool({
    name: 'recall_output',
    description: RECALL_DESCRIPTION,
    parameters: {
      id: {
        type: 'string',
        required: true,
        description: 'The number from the hidden-output marker, e.g. "1234".',
      },
      offset: { type: 'integer', description: 'Start at this character (to continue a cut recall).' },
      limit: { type: 'integer', description: 'At most this many characters (default 60000, also capped by the room left in the window).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          found: { type: 'boolean', required: true },
          text: { type: 'string', required: true },
          seq: { type: 'integer' },
          truncated: { type: 'boolean' },
          total: { type: 'integer' },
          offset: { type: 'integer' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      if (!exec.agent) throw new Error('recall_output requires an owning agent session')
      const room = recallRoomChars(runtime, exec.agent.session)
      const result = recallToolOutput(exec.agent.session, args.id, { offset: args.offset, limit: args.limit, room })
      record(exec.agent.session, 'recall', { reason: result.found ? 'recalled' : 'not-found', id: String(args.id), callId: exec.callId, truncated: result.truncated ?? false, offset: args.offset ?? 0, limit: args.limit ?? null, room: room ?? null, after: result.text })
      countRecallInLog(result, args, exec.agent.session.id)
      return result
    },
  }))
}
