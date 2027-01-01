import { createEngineTuner } from '../compaction/engine-tuning.js'
import { createOutputMasker } from '../masking/output-masker.js'
import { createPoolTracker } from '../pool/pool-tracker.js'
import { resolveSettings } from './resolve-settings.js'

/**
 * Everything one mount of the plugin shares between its tools and listeners:
 *  - `ctx`, `config`: the mount's context and the raw config values;
 *  - `settings`: the config with defaults filled in and validated (set by resolveRuntimeSettings);
 *  - `warn`, `info`: the host logger;
 *  - `pool`, `masker`, `engine`: the shared-pool tracker, output masker and engine tuner (the last two set by resolveRuntimeSettings);
 *  - `anchorHooks`: no-ops until the task anchor registers its real ones;
 *  - `steppingSession`, `capCanary`, `terseCanary`: set while the mount is wired and while steps run.
 * Per-process state that must survive a settings remount lives in module-scoped
 * stores instead (see src/state, src/pool/live-chats.js).
 */
export function createPluginRuntime(ctx, config) {
  const runtime = {
    ctx,
    config,
    settings: undefined,
    warn: msg => (ctx.logger?.warn ?? console.warn).call(ctx.logger ?? console, msg),
    info: msg => (ctx.logger?.info ?? console.log).call(ctx.logger ?? console, msg),
    anchorHooks: { tick: () => {}, compacted: () => {} },
    // The session currently stepping: the canaries fire from there, so their notices ride that chat's next result.
    steppingSession: undefined,
    capCanary: null,
    terseCanary: null,
  }
  runtime.pool = createPoolTracker({ ctx, config })
  return runtime
}

/**
 * Resolve and validate the settings (this is where a bad config throws), then
 * build the parts that depend on them. Tools registered before this call read
 * `runtime.settings` only when they run.
 */
export function resolveRuntimeSettings(runtime) {
  runtime.settings = resolveSettings(runtime.config)
  runtime.masker = createOutputMasker(runtime)
  runtime.engine = createEngineTuner(runtime)
}
