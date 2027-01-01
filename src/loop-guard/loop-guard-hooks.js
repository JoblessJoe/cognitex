import { record, errData } from '../infra/ledger.js'
import { maskedRecallIdForCall } from '../masking/recall-ids.js'
import { LOOP_GUARD_DEFAULTS } from './guard-defaults.js'
import { createGuardRegistry } from './guard-registry.js'

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Partial<typeof LOOP_GUARD_DEFAULTS> & { enabled?: boolean }} [config]
 * @param {ReturnType<typeof createGuardRegistry>} [registry] - pass a
 *   module-scoped registry to survive settings remounts (W13).
 */
export function applyLoopGuard(ctx, config = {}, registry = createGuardRegistry()) {
  if (config.enabled === false) return
  const opts = { ...LOOP_GUARD_DEFAULTS, ...config }
  const guardFor = agent => registry.guardFor(agent, opts)

  // Deny rung: block a call before it runs when it is over the deny threshold
  // or a known-dead failure. Warn-level hits are recorded and let through.
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.agent) {
      try {
        const { action, reason, detector, strikes } = guardFor(exec.agent).observe(exec.name, exec.arguments, exec.callId, callId => maskedRecallIdForCall(exec.agent.session, callId))
        if (action === 'deny') {
          registry.takePendingWarn(exec.agent, exec.callId)
          record(exec.agent.session, 'loop-guard', { reason: 'deny', callId: exec.callId, tool: exec.name, detector, strikes, text: reason })
          return { kind: 'deny', reason }
        }
        if (action === 'warn') registry.setPendingWarn(exec.agent, exec.callId, { reason, detector, strikes })
      } catch (error) {
        record(exec.agent?.session, 'error', errData('loop-guard pre-execute', error, { tool: exec.name }))
      }
    }
    return next()
  })

  // Warn rung + failure tally: after the result is known, append the steer note
  // (same content-append pattern as the nudge) and record success/failure.
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (!exec.agent) return decision
    try {
      guardFor(exec.agent).reportResult(exec.name, exec.arguments, result?.isError === true)
      const pending = registry.takePendingWarn(exec.agent, exec.callId)
      if (pending !== undefined) {
        const warn = pending.reason
        const content = decision?.content ?? result?.content
        if (Array.isArray(content) && decision?.kind !== 'deny') {
          record(exec.agent.session, 'loop-guard', { reason: 'warn', callId: exec.callId, tool: exec.name, detector: pending.detector, strikes: pending.strikes, text: warn })
          return { ...decision, content: [...content, { type: 'text', text: warn }] }
        }
        record(exec.agent.session, 'loop-guard', { reason: 'warn-dropped', callId: exec.callId, tool: exec.name, detector: pending.detector, strikes: pending.strikes, text: warn })
      }
    } catch (error) {
      record(exec.agent?.session, 'error', errData('loop-guard post-execute', error, { tool: exec.name }))
    }
    return decision
  })

  // A fresh user message is new intent: clear the loop state.
  ctx.on('agent/pre-step', ({ agent, messages }, next) => {
    if (agent && messages.some(m => m.source?.kind === 'user')) guardFor(agent).reset()
    return next()
  })
}
