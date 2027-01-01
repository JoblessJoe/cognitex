import { errData, record } from '../infra/ledger.js'
import { queueNotice, GLOBAL_NOTICE_KEY } from '../state/operator-notices.js'
import { createCapCanary } from './cap-canary.js'

// One ledger line per distinct (session, proposed -> effective) pair, not per request.
const lastReplyCap = new Map()
function noteReplyCap(session, step, proposed, effective) {
  const key = `${proposed ?? 'unset'}->${effective}`
  const id = session?.id ?? GLOBAL_NOTICE_KEY
  if (lastReplyCap.get(id) === key) return
  lastReplyCap.delete(id)
  lastReplyCap.set(id, key)
  if (lastReplyCap.size > 256) lastReplyCap.delete(lastReplyCap.keys().next().value)
  record(session, 'reply-cap', { reason: 'maxTokens-capped', step, proposedMaxTokens: proposed ?? null, effectiveMaxTokens: effective })
}

/** Canary for the deprecated agent/request hook: warns once if it never fires. */
function createReplyCapCanary(runtime) {
  return createCapCanary({
    warn: () => {
      const msg = 'cognitex: the agent/request hook has not fired across several steps — the reply-reserve cap (maxOutputTokens) is INACTIVE. dsh deprecated this hook with no per-request replacement; if it was removed, requests no longer carry the output reserve and compaction-basic\'s trigger math changes. Check that requests still carry a maxTokens reserve.'
      runtime.warn(msg)
      record(runtime.steppingSession, 'canary', { reason: 'agent-request-hook-silent', text: msg })
      queueNotice(runtime.steppingSession, msg)
    },
  })
}

/** The reply cap for one request: `maxOutputTokens`, never raising a lower value the request or the adapter's model entry already has. */
async function replyCapFor(ctx, payload, proposed, maxOutputTokens) {
  let cap = maxOutputTokens
  if (proposed.maxTokens === undefined) {
    // `modelInfo`, not `info`: the outer `info` is this plugin's logger.
    const modelInfo = await ctx.get('llm')?.resolveModelInfo?.(proposed.provider, proposed.model, payload.signal)
    if (typeof modelInfo?.defaultMaxTokens === 'number') cap = Math.min(cap, modelInfo.defaultMaxTokens)
  } else {
    cap = Math.min(cap, proposed.maxTokens)
  }
  return cap
}

/**
 * Reply reserve. Every request reserves `maxTokens` for the reply, and
 * compaction-basic subtracts that same reserve from its trigger. dsh's DeepSeek
 * adapter defaults it to 256,000 — more than a local window. Cap it, never
 * raising a lower value. Sets `runtime.capCanary` (null when the cap is off).
 */
export function registerReplyCap(runtime) {
  const { ctx } = runtime
  const { maxOutputTokens } = runtime.settings
  runtime.capCanary = maxOutputTokens === false ? null : createReplyCapCanary(runtime)
  if (maxOutputTokens === false) return
  ctx.on('agent/request', async (payload, next) => {
    runtime.capCanary.noteFire()
    const proposed = await next()
    try {
      const cap = await replyCapFor(ctx, payload, proposed, maxOutputTokens)
      if (cap !== proposed.maxTokens) noteReplyCap(payload.agent?.session, payload.step, proposed.maxTokens, cap)
      return cap === proposed.maxTokens ? proposed : { ...proposed, maxTokens: cap }
    } catch (error) {
      record(payload.agent?.session, 'error', errData('agent/request reply cap', error))
      return proposed
    }
  })
}
