import { prepareAnchor } from '../anchor/anchor-boot.js'
import { registerAnchorHooks } from '../anchor/register-anchor-hooks.js'
import { registerBashCap } from '../bash-output/bash-cap-hook.js'
import { registerCompactionCounter } from '../compaction/compaction-counter-hook.js'
import { registerSafePointBoundaries } from '../compaction/safe-point-hooks.js'
import { registerAttribution } from '../context/attribution-hook.js'
import { registerNudge } from '../context/nudge-hook.js'
import { registerSystemPromptHook } from '../context/system-prompt-hook.js'
import { registerLoopGuard } from '../loop-guard/register-loop-guard.js'
import { registerChatStatusTracking } from '../pool/chat-status-tracking.js'
import { registerReplyCap } from '../reply-cap/reply-cap-hook.js'
import { registerAnchorUpdateTool } from '../tools/anchor-update-tool.js'
import { registerCompactNowTool } from '../tools/compact-now-tool.js'
import { registerContextStatusTool } from '../tools/context-status-tool.js'
import { registerCurateTool } from '../tools/curate-tool.js'
import { registerRecallOutputTool } from '../tools/recall-output-tool.js'
import { registerWindowRoute } from '../web/window-route.js'
import { registerNoticeDelivery } from '../hooks/notice-delivery-hook.js'
import { registerPreStep } from '../hooks/pre-step-hook.js'
import { createTerseSummaryCanary, registerTerseSummary } from '../hooks/terse-summary-hook.js'
import { createPluginRuntime, resolveRuntimeSettings } from './plugin-runtime.js'

/**
 * Wire one mount of the plugin: the shared-pool tracking, the five tools and
 * every listener. Listener ORDER matters (later listeners wrap earlier ones,
 * `prepend` ones run outermost), so keep this sequence.
 */
export function registerPluginBody(ctx, config) {
  const runtime = createPluginRuntime(ctx, config)
  registerChatStatusTracking(runtime)
  registerWindowRoute(runtime)
  registerCompactNowTool(runtime)
  registerContextStatusTool(runtime)
  registerRecallOutputTool(runtime)
  registerCurateTool(runtime)
  registerAnchorUpdateTool(runtime)
  resolveRuntimeSettings(runtime)
  registerNoticeDelivery(runtime)
  registerTerseSummary(runtime)
  prepareAnchor(runtime)
  registerReplyCap(runtime)
  runtime.terseCanary = createTerseSummaryCanary(runtime)
  registerBashCap(runtime)
  registerSystemPromptHook(runtime)
  registerSafePointBoundaries(runtime)
  registerCompactionCounter(runtime)
  registerAnchorHooks(runtime)
  registerLoopGuard(runtime)
  registerAttribution(runtime)
  registerNudge(runtime)
  registerPreStep(runtime)
}
