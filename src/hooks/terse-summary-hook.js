import { record } from '../infra/ledger.js'
import { createTerseCanary, installTerseSummarizer, uninstallTerseSummarizer } from '../compaction/terse-summary.js'
import { queueNotice } from '../state/operator-notices.js'

/**
 * Swap the core COMPACTION_INSTRUCTION (final user message of the summarizer
 * call) for the terse variant: text-only role line, running tallies, copy-only
 * numbers (see terse-summary.js). Only the tail message changes, so the
 * summarizer call stays a prefix-cache hit. Idempotent per llm service; default on.
 */
export function registerTerseSummary(runtime) {
  const { ctx, config, info } = runtime
  if (config.terseSummary !== false) {
    if (installTerseSummarizer(ctx)) {
      record(null, 'terse-summary', { reason: 'installed' })
      info('cognitex: terse compaction instruction installed')
    }
    // Restore llm.stream when this plugin mount is disposed (a remount re-installs).
    ctx.effect?.(() => () => { uninstallTerseSummarizer(ctx) })
  } else {
    // A live settings change can turn terse off; the wrapper (installed once
    // per llm service) stays but must pass through until the next install.
    installTerseSummarizer(ctx, false)
  }
}

/**
 * W10 canary (REVIEW-2026-12-16): same silent-death insurance as the reply-cap
 * canary — if core rewords the compaction instruction marker, the terse swap
 * stops matching and summaries quietly revert to verbose. Warn once when
 * compaction requests flow but none matched the marker.
 */
export function createTerseSummaryCanary(runtime) {
  return createTerseCanary({
    warn: () => {
      const msg = 'cognitex: compaction requests are flowing but none carried the known compaction instruction marker — the terse-summary swap is INACTIVE (core reworded the instruction?). Summaries will use the verbose core instruction until this is updated.'
      runtime.warn(msg)
      record(runtime.steppingSession, 'canary', { reason: 'terse-marker-unmatched', text: msg })
      queueNotice(runtime.steppingSession, msg)
    },
  })
}
