import { errData, record } from '../infra/ledger.js'
import { deliverNotices } from '../state/operator-notices.js'

/**
 * Drain operator notices onto the next tool result of the owning session
 * (the queue and formatter live in state/operator-notices.js). Registered
 * first, so this listener is the outermost: the notice block lands after every
 * other steering append on the result.
 */
export function registerNoticeDelivery(runtime) {
  const { ctx } = runtime
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    try {
      if (decision?.kind !== 'accept' || decision.value !== undefined) return decision
      const delivery = deliverNotices(exec.agent?.session)
      if (!delivery) return decision
      const content = decision.content ?? result?.content
      if (!Array.isArray(content)) {
        record(exec.agent?.session, 'notice', { reason: 'delivery-skipped-no-content', callId: exec.callId, count: delivery.count, text: delivery.text })
        return decision
      }
      record(exec.agent?.session, 'notice', { reason: 'delivered', callId: exec.callId, tool: exec.name, count: delivery.count, dropped: delivery.dropped, text: delivery.text })
      return { ...decision, content: [...content, { type: 'text', text: delivery.text }] }
    } catch (error) {
      record(exec.agent?.session, 'error', errData('notice delivery', error, { callId: exec.callId }))
      return decision
    }
  })
}
