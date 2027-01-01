import { DEFAULT_SAFE_POINT_RATIO, completedCount, finishedStep } from '../compaction/safe-point.js'
import { errData, record } from '../infra/ledger.js'
import { bigOutputsLine } from './context-status-text.js'
import { NUDGE_DEFAULTS, nextNudge } from './nudge.js'
import { busyOnModel, poolPressure } from './shared-pool.js'
import { usageOf } from '../state/pressure-state.js'

const nudgeState = new WeakMap() // agent -> { level, done } (module-scoped, W13: nudge levels survive remounts)
const POOL_CHECK_INTERVAL_MS = 30_000

/** The nudge band settings: defaults, then the user's overrides; throws when they cannot work together. */
function resolveNudgeBand(config, safeRatio) {
  const n = { ...NUDGE_DEFAULTS, threshold: safeRatio === false ? DEFAULT_SAFE_POINT_RATIO : safeRatio, ...(config.nudge ?? {}) }
  if (!(n.threshold > 0 && n.threshold < 1 && n.within > 0 && n.within < n.threshold && n.step > 0)) {
    throw new Error('cognitex: nudge needs 0 < threshold < 1, 0 < within < threshold, step > 0')
  }
  return n
}

/** A finished todo item is the "job done" boundary; below the threshold only that nudges. */
function finishedTodoBoundary(exec, st) {
  if (exec.name !== 'todo_write') return false
  const done = completedCount(exec.arguments)
  const boundary = finishedStep(st.done, done)
  st.done = done
  return boundary
}

/**
 * F5 (REVIEW-2026-12-16): when the shared KV pool is tight, appending
 * the biggest visible outputs' curate ids lets the model free space
 * immediately — no context_status round-trip first. At most ONE such
 * line per chat, and only when there is actually something to curate
 * (burning the flag on an empty list would waste it); the pool query
 * is rate-limited to once per 30 s because this runs after every tool.
 */
async function poolTightCurateHint(runtime, exec, st) {
  if (st.tightNudged || runtime.settings.mask === false) return ''
  const now = Date.now()
  if (st.lastPoolCheck && now - st.lastPoolCheck <= POOL_CHECK_INTERVAL_MS) return ''
  st.lastPoolCheck = now
  try {
    const share = await runtime.pool.poolShare(exec.agent.session)
    if (!share) return ''
    const running = busyOnModel(share.chats, share.target)
    const { tight } = poolPressure(share.pool, running, share.reserve)
    if (!tight) return ''
    const line = bigOutputsLine(exec.agent.session, runtime.settings.mask)
    if (!line) return ''
    st.tightNudged = true
    return `[cognitex: pool tight — ${line} — curate them now if you are done with them]`
  } catch (error) {
    record(exec.agent.session, 'error', errData('nudge pool check', error))
    return ''
  }
}

/**
 * Nudges: tell the model when it is close to the threshold; it picks the moment.
 * The reminder is appended to the tool result as a transparent text block.
 */
export function registerNudge(runtime) {
  const { ctx, config } = runtime
  if (config.nudge === false) return
  const band = resolveNudgeBand(config, runtime.settings.safeRatio)
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    try {
      if (!exec.agent || exec.name === 'compact_now' || exec.name === 'context_status') return decision
      if (decision?.kind !== 'accept' || decision.value !== undefined || result?.isError) return decision
      const content = decision.content ?? result?.content
      if (!Array.isArray(content)) return decision
      let st = nudgeState.get(exec.agent)
      if (!st) nudgeState.set(exec.agent, st = { level: -1 })
      const boundary = finishedTodoBoundary(exec, st)
      const text = nextNudge(st, usageOf(runtime.ctx, exec.agent.session).percentUsed, band, boundary)
      const tightLine = await poolTightCurateHint(runtime, exec, st)
      const extra = text && tightLine ? `${text} ${tightLine}` : (text || tightLine)
      if (!extra) return decision
      record(exec.agent.session, tightLine && !text ? 'pool-tight' : 'nudge', { reason: text ? 'usage-threshold' : 'pool-tight-curate-hint', callId: exec.callId, tool: exec.name, percentUsed: usageOf(runtime.ctx, exec.agent.session).percentUsed ?? null, text: extra })
      return { ...decision, content: [...content, { type: 'text', text: extra }] }
    } catch (error) {
      record(exec.agent?.session, 'error', errData('nudge', error, { callId: exec.callId }))
      return decision
    }
  })
}
