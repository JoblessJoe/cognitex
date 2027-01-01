import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { errData, record } from '../infra/ledger.js'
import { chats } from '../pool/live-chats.js'
import { renderAnchorInjection } from './anchor-injection-text.js'
import { readAnchorFile } from './anchor-file-io.js'
import { anchorPathFor } from './anchor-paths.js'
import { anchorState } from './anchor-state.js'
import { latestSummaryText } from './anchor-survival.js'
import { createAnchorTick } from './anchor-tick.js'
import { createPostCompactionInjection } from './anchor-post-compaction.js'

/**
 * Injection listener: NOT prepended, so it runs after the compaction
 * listener has rewritten history; the anchor lands at the END of the
 * admitted batch (U-curve: edges get the model's attention). Same splice
 * pattern as dsh's own agent-instructions plugin.
 */
function registerPostCompactionInjection(runtime, injectionFor) {
  runtime.ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next) => {
    const decision = await next()
    try {
      if (!agent || signal?.aborted || decision.kind === 'reject') return decision
      const text = injectionFor(agent, step)
      if (!text) return decision
      record(agent.session, 'anchor', { reason: 'inject-after-compaction', step, text, after: text })
      const message = createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'cognitex-anchor' },
      })
      const lastClaimed = decision.messages.findLastIndex(m => messages.includes(m))
      return { ...decision, messages: decision.messages.toSpliced(lastClaimed + 1, 0, message) }
    } catch (error) {
      record(agent?.session, 'error', errData('anchor injection', error, { step }))
      return decision
    }
  })
}

/**
 * Stall + periodic anchors ride on the previous tool result, NOT a mid-turn
 * user message: a new user turn makes Qwen's chat template re-render every
 * earlier assistant turn, which breaks the whole llama.cpp prefix cache
 * (measured: cacheRead collapses at step 15/30).
 */
function registerPeriodicAndStallInjection(runtime) {
  const anchorCfg = runtime.settings.anchor
  const anchorOf = agent => anchorPathFor(anchorCfg, agent)
  runtime.ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    try {
      const st = exec.agent && anchorState.get(exec.agent)
      if (!st || exec.name === 'compact_now' || exec.name === 'context_status') return decision
      if (decision?.kind !== 'accept' || decision.value !== undefined || result?.isError) return decision
      // Renamed from `next` (2026-12-27 review): it shadowed the waterfall's
      // `next()` continuation, a readability trap if anyone adds a later path.
      const nextStep = st.step + 1
      const stall = st.stalled && nextStep - st.lastStallInject >= anchorCfg.stallSteps
      if (!stall && nextStep - st.lastInjectStep < anchorCfg.everySteps) return decision
      const content = decision.content ?? result?.content
      const file = readAnchorFile(anchorOf(exec.agent))
      if (!Array.isArray(content) || file === null) return decision
      st.lastInjectStep = nextStep
      if (stall) st.lastStallInject = nextStep
      const text = stall
        ? renderAnchorInjection(file, { mode: 'stall', stalledSteps: st.stall.stalledSteps, completed: st.lastCompleted })
        : renderAnchorInjection(file, { mode: 'periodic' })
      record(exec.agent.session, 'anchor', { reason: stall ? 'inject-stall' : 'inject-periodic', callId: exec.callId, tool: exec.name, step: nextStep, text })
      return { ...decision, content: [...content, { type: 'text', text }] }
    } catch (error) {
      record(exec.agent?.session, 'error', errData('anchor periodic/stall append', error, { callId: exec.callId }))
      return decision
    }
  })
}

/**
 * Structural compaction detection: core appends a `compaction/end` event
 * to the session for EVERY compaction (our own safe-point ones, compact_now,
 * and core's emergency trigger alike). Failed compactions carry `data.error`
 * and rewrote nothing, so they are ignored.
 * F8 telemetry (REVIEW-2026-12-16): every successful compaction also logs
 * ONE line — summary size in estimated tokens — so summary-cap tuning
 * across models is measurable instead of guesswork. The survival verdict
 * rides on the anchor injection line (checkSurvival), which is the only
 * place the goal fragment is known.
 */
function registerCompactionEndTelemetry(runtime) {
  const { info } = runtime
  runtime.ctx.on('session/event', (session, event) => {
    try {
      if (event?.type !== 'compaction/end' || event.data?.error) return
      const agent = chats.get(session.id)?.ref.deref()
      const st = agent && anchorState.get(agent)
      if (st) st.compactedFlag = true
      // Summary size: the newest surface user message carrying the
      // <compacted-summary> frame (core's frameSummary wrapper).
      const summary = latestSummaryText(session)
      if (summary !== undefined) {
        record(session, 'compaction-summary', { reason: 'summary-written', tokensAfter: Math.round(summary.length / 4), after: summary })
        info(`cognitex: compaction summary ~${Math.round(summary.length / 4)} tok (~${summary.length} chars)`)
      }
    } catch (error) {
      record(session, 'error', errData('compaction summary telemetry', error))
    }
  }, { global: true })
}

/**
 * Task anchor: scaffold, refresh, stall watch, post-compaction re-injection
 * (see anchor-file-render.js). Fills in `runtime.anchorHooks` (no-ops while the anchor is
 * off): `tick(agent, step, isBoundary)` per pre-step, and `compacted(agent)`
 * after any compaction so the next pre-step re-injects the anchor.
 */
export function registerAnchorHooks(runtime) {
  if (!runtime.settings.anchor.enabled) return
  const anchorTick = createAnchorTick(runtime)
  registerPostCompactionInjection(runtime, createPostCompactionInjection(runtime))
  registerPeriodicAndStallInjection(runtime)
  runtime.anchorHooks.tick = anchorTick
  runtime.anchorHooks.compacted = agent => {
    const st = anchorState.get(agent)
    if (st) st.compactedFlag = true
  }
  registerCompactionEndTelemetry(runtime)
}
