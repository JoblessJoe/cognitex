import { busyOnModel, poolPressure } from '../context/shared-pool.js'
import { errData, record } from '../infra/ledger.js'
import { flushNoticesAtIdle, queueNotice } from '../state/operator-notices.js'
import { chats } from './live-chats.js'

/** A subagent was just dispatched: warn when the shared pool has no room for it. */
function warnIfPoolTightForSubagent(runtime, agent) {
  runtime.pool.poolShare(agent.session).then(share => {
    if (!share) return
    const running = busyOnModel(share.chats, share.target)
    const { tight, freeTokens } = poolPressure(share.pool, running, share.reserve)
    if (tight) {
      const msg = `cognitex: subagent dispatched into a tight shared KV pool (${freeTokens} of ${share.pool} tokens free, ${running.length} running); the bigger chats will compact to make room`
      runtime.warn(msg)
      record(agent.session, 'pool-tight', { reason: 'subagent-dispatched', freeTokens, pool: share.pool, running: running.length })
      queueNotice(agent.session, msg)
    }
  }).catch(error => record(agent.session, 'error', errData('subagent pool check', error)))
}

/**
 * Track every chat and subagent in this process (for the shared KV pool) from
 * the agent's status events; flush undelivered operator notices when one goes idle.
 */
export function registerChatStatusTracking(runtime) {
  runtime.ctx.on('agent/status', ({ status, agent }, next) => {
    const id = agent?.session?.id
    if (id) {
      const fresh = !chats.has(id)
      chats.set(id, { ref: new WeakRef(agent), busy: status !== 'idle', at: Date.now() })
      if (fresh && status !== 'idle' && (agent.session.header?.delegationDepth ?? 0) > 0) {
        warnIfPoolTightForSubagent(runtime, agent)
      }
      if (status === 'idle') flushNoticesAtIdle(agent.session)
    }
    return next?.()
  })
}
