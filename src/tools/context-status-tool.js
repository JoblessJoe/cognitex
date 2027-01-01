import { defineTool } from '@deepseek-ai/dsh-tools'
import { busyOnModel, poolPressure, withWindow } from '../context/shared-pool.js'
import { bigOutputsLine, renderContextStatus } from '../context/context-status-text.js'
import { compactionCountOf } from '../state/compaction-counts.js'
import { usageOf } from '../state/pressure-state.js'

const CONTEXT_STATUS_DESCRIPTION =
  'Check real, current context-window usage for this session: tokens used so far and the '
  + 'model\'s actual context-window size, whatever model this session happens to be running. '
  + 'Call this right after finishing any self-contained step — e.g. right after todo_write '
  + 'marks an item completed, never mid-edit or with unfinished work pending — instead of '
  + 'guessing whether the conversation "feels long." Use the result to judge whether what is '
  + 'left is enough for the next step specifically (a big file read, a long diff, a subagent '
  + 'dispatch), not just whether percentUsed has crossed some fixed number — a step that '
  + 'turns out larger than expected can still blow past a comfortable-looking percentage. '
  + 'Compact only when the job is done and usage is high (roughly 65%+, or past the safe '
  + 'point, or a reminder says so) — not at moderate usage; context is useful. Harmless to call anytime — read-only, never '
  + 'modifies the session.'

/** dsh >= 0.4 rejects `undefined` property values (not lossless JSON): drop them. */
function lossless(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined))
}

/** The numbers `context_status` reports for one session, plus the plugin's own knobs so the rendered advice matches config. */
async function contextStatusOf(runtime, session) {
  const { ctx, pool, settings } = runtime
  const share = await pool.poolShare(session)
  const usage = withWindow(usageOf(ctx, session), share?.contextWindow)
  const safePointRatio = settings.safeRatio === false ? undefined : settings.safeRatio
  const bigOutputs = bigOutputsLine(session, settings.mask)
  const compactions = compactionCountOf(session.id)
  if (share === undefined) return lossless({ ...usage, safePointRatio, bigOutputs, compactions })
  const running = busyOnModel(share.chats, share.target)
  const { tight } = poolPressure(share.pool, running, share.reserve)
  return lossless({ ...usage, safePointRatio, poolTight: tight, poolOthers: running.length, bigOutputs, compactions })
}

/** Registers `context_status`: read-only real token usage against the model's actual window. */
export function registerContextStatusTool(runtime) {
  runtime.ctx.tools.register(defineTool({
    name: 'context_status',
    description: CONTEXT_STATUS_DESCRIPTION,
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          available: { type: 'boolean', required: true },
          contextWindow: { type: 'integer' },
          usedTokens: { type: 'integer' },
          percentUsed: { type: 'number' },
          estimated: { type: 'boolean' },
          safePointRatio: { type: 'number' },
          poolTight: { type: 'boolean' },
          poolOthers: { type: 'integer' },
          bigOutputs: { type: 'string' },
          compactions: { type: 'integer' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderContextStatus(value) }],
    },
    async execute(_args, exec) {
      if (!exec.agent) {
        throw new Error('context_status requires an owning agent session')
      }
      return contextStatusOf(runtime, exec.agent.session)
    },
  }))
}
