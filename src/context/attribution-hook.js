import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { errData, record } from '../infra/ledger.js'
import { labelMessage, labelSurfaceInjections, needsNoticeLabel } from './attribution.js'

/**
 * dsh delivers agent instructions, runtime context, subagent results,
 * compaction checkpoints, restart wakes, ... as role:user records. They
 * repeat within a conversation (compaction re-injects the whole baseline),
 * and weak local models read the repetition literally: "the user sent the
 * same message for the 5th time" — observed verbatim across 7+ sessions
 * (BUGS.md 2026-12-22). Every non-user-authored user-role block gets one
 * leading line naming its source and stating it is not from the user.
 */
export function registerAttribution(runtime) {
  const { ctx, config, info } = runtime
  if (config.attribution === false || !runtime.settings.rewritesOk) return
  // `prepend`: this must be the OUTERMOST pre-step listener. agent-instructions
  // dedups its reconciliation batches by deep-equality against
  // decision.messages inside ITS post-next() phase — if labels were applied
  // before that check, every batch would look "new" and re-inject. Outermost
  // means its check sees the unmarked messages, and this pass sees the final
  // decision (all other listeners' injections included) before core appends.
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    try {
      if (!agent || signal?.aborted || decision.kind === 'reject') return decision
      // 1. Fresh injections (this step's claimed batch + other listeners'
      //    splices) get labeled BEFORE core appends them to the session.
      let messages = decision.messages
      if (Array.isArray(messages) && messages.some(needsNoticeLabel)) {
        const kinds = messages.filter(needsNoticeLabel).map(m => m.source?.kind ?? 'unknown')
        record(agent.session, 'attribution', { reason: 'fresh-injection-labeled', step: undefined, count: kinds.length, sources: kinds })
        messages = messages.map(m => labelMessage(m, createUserMessage))
      }
      // 2. Older surface nodes — pre-fix history, post-compaction
      //    checkpoints, runtime-context snapshots appended outside decision
      //    messages — get model-only labeled replacement copies (the same
      //    surface-replace masking uses; the durable log keeps originals).
      const replaced = labelSurfaceInjections(agent.session, createUserMessage)
      if (replaced > 0) record(agent.session, 'attribution', { reason: 'surface-relabeled', count: replaced })
      if (replaced > 0) info(`cognitex: attribution — labeled ${replaced} harness injection(s) already on the surface`)
      return { ...decision, messages }
    } catch (error) {
      record(agent?.session, 'error', errData('attribution', error))
      return decision
    }
  }, { prepend: true })
}
