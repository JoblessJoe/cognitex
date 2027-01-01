import { errData, record } from '../infra/ledger.js'
import { capBashDecision } from './cap-bash-decision.js'

/**
 * Cap one bash/job_output result at delivery time (the full output is always
 * saved to a file, so nothing is lost). `read` results are left to dsh's own
 * 51,200 cap.
 */
export function registerBashCap(runtime) {
  const { ctx } = runtime
  const { bashMaxChars, bashCap, bashCapPatterns } = runtime.settings
  if (bashMaxChars === false) return
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    // The cap must never break the session: capBashDecision is written not to
    // throw, and this try/catch is the backstop for anything it misses, so a
    // bad result shape passes the decision through untouched.
    try {
      return capBashDecision(exec, result, decision, {
        maxChars: bashMaxChars,
        mode: bashCap,
        ...(bashCapPatterns !== undefined ? { patterns: bashCapPatterns } : {}),
      })
    } catch (error) {
      record(exec.agent?.session, 'error', errData('bash cap', error, { callId: exec.callId }))
      return decision
    }
  })
}
