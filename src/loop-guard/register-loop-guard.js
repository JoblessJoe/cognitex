import { errData, record } from '../infra/ledger.js'
import { queueNotice } from '../state/operator-notices.js'
import { applyLoopGuard } from './loop-guard-hooks.js'
import { createGuardRegistry } from './guard-registry.js'

// Loop-guard state (strikes, dead keys), module-scoped so a settings remount keeps it.
const guardRegistry = createGuardRegistry()

/**
 * Loop guard v2 (see loop-guard-core.js) replaces dsh-loop-breaker v1: near-dup
 * detection, a warn rung before the deny rung, alternation (A-B-A-B)
 * detection, and error-blind retries. Listeners are registered on this
 * plugin's own ctx, so a volatile settings change (which remounts the plugin
 * body) disposes and re-registers them cleanly.
 */
export function registerLoopGuard(runtime) {
  const { ctx, config } = runtime
  if (config.loopGuard === false) return
  try {
    applyLoopGuard(ctx, config.loopGuard ?? {}, guardRegistry)
  } catch (error) {
    const msg = `cognitex: loop guard failed to start: ${error instanceof Error ? error.message : String(error)}`
    runtime.warn(msg)
    record(null, 'error', errData('loop guard start', error))
    queueNotice(null, msg) // no session yet; rides the next tool result
  }
}
