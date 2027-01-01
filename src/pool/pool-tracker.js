import { DEFAULT_SUMMARY_MAX_TOKENS } from '../compaction/engine-tune.js'
import { DEFAULT_MAX_OUTPUT_TOKENS } from '../config/defaults.js'
import { sharedWindow } from '../context/shared-pool.js'
import { errData, record } from '../infra/ledger.js'
import { usageOf } from '../state/pressure-state.js'
import { chats, liveChats } from './live-chats.js'

const routeOf = session => session.requestContext?.()

/**
 * Room each running chat keeps free on a shared pool: its reply, or a compaction summary.
 * `false` means "off" — the cap is disabled, so the reply takes no pool room
 * (2026-12-27 review: the old code reserved the default size anyway,
 * contradicting false=off). A missing value falls back to the default.
 */
function poolReserveFor(config) {
  return Math.max(
    config.maxOutputTokens === false ? 0 : config.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    config.summaryMaxTokens === false ? 0 : config.summaryMaxTokens ?? DEFAULT_SUMMARY_MAX_TOKENS,
  )
}

/** Label for one chat in the meter's split view. */
function poolChatLabel({ depth, header, isSelf, isViewerParent }) {
  if (depth > 0) return header.agentPreset ?? 'subagent'
  if (isSelf) return 'this chat'
  return isViewerParent ? 'main chat' : 'other chat'
}

/**
 * Everyone on this chat's pool for the meter's split view: this chat plus
 * every running chat on the same model, each with its own fair window.
 */
function poolChats(share, selfId) {
  const sameModel = share.chats.filter(c => c.provider === share.target.provider && c.model === share.target.model)
  // The viewer always shows up, idle or not (without changing anyone's budget).
  const viewerParent = chats.get(selfId)?.ref.deref()?.session.header?.parentSession
  return sameModel.filter(c => c.busy || c.id === selfId).map(c => {
    const header = chats.get(c.id)?.ref.deref()?.session.header ?? {}
    const depth = header.delegationDepth ?? 0
    return {
      self: c.id === selfId,
      label: poolChatLabel({ depth, header, isSelf: c.id === selfId, isViewerParent: c.id === viewerParent }),
      depth,
      usedTokens: c.usedTokens ?? 0,
      contextWindow: sharedWindow(share.pool, c.id, sameModel, share.target, share.reserve).contextWindow,
    }
  }).sort((a, b) => Number(b.self) - Number(a.self) || a.depth - b.depth || b.usedTokens - a.usedTokens)
}

/**
 * Shared-KV-pool accounting for one plugin mount.
 * `poolShare(session)`: this chat's share of its model's pool, or undefined when the model has none.
 * `poolChats(share, selfId)`: the per-chat split for the composer meter.
 */
export function createPoolTracker({ ctx, config }) {
  const poolReserve = poolReserveFor(config)

  async function poolShare(session) {
    const target = routeOf(session)
    const pools = ctx.get('llmContextPools')
    if (!target || typeof pools?.sharedPool !== 'function') return undefined
    const pool = await pools.sharedPool(target.provider, target.model).catch(error => {
      record(session, 'error', errData('sharedPool lookup', error, { provider: target.provider, model: target.model }))
      return undefined
    })
    if (!pool) return undefined
    const others = liveChats().map(({ id, agent, busy }) => ({
      id, busy, ...routeOf(agent.session), usedTokens: usageOf(ctx, agent.session).usedTokens,
    }))
    return { ...sharedWindow(pool, session.id, others, target, poolReserve), reserve: poolReserve, chats: others, target }
  }

  return { poolShare, poolChats }
}
