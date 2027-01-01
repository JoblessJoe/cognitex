import { createLoopGuard } from './loop-guard-core.js'

/**
 * The per-process guard registry (REVIEW-2026-12-16 W13). A volatile settings
 * change remounts the plugin body, which used to wipe every agent's strikes,
 * dead-end flags and pending warns — a mid-run settings edit could re-arm a
 * loop the guard had already denied. The registry lives at module scope in
 * register-loop-guard.js, so the state survives remounts; when the loop-guard CONFIG
 * changes, the guards are recreated fresh (new policy, new strikes).
 */
export function createGuardRegistry() {
  let guards = new WeakMap()
  let pendingWarn = new WeakMap()
  let optsKey = null
  return {
    /** The guard for `agent`, recreated when `opts` change. */
    guardFor(agent, opts) {
      const key = JSON.stringify(opts)
      if (key !== optsKey) {
        optsKey = key
        guards = new WeakMap()
        pendingWarn = new WeakMap()
      }
      let g = guards.get(agent)
      if (!g) guards.set(agent, g = createLoopGuard(opts))
      return g
    },
    // Keyed by callId so parallel calls of one agent each keep their own warn.
    setPendingWarn(agent, callId, reason) {
      let m = pendingWarn.get(agent)
      if (!m) pendingWarn.set(agent, m = new Map())
      m.set(callId, reason)
    },
    /** The pending warn for this call, cleared once read. */
    takePendingWarn(agent, callId) {
      const m = pendingWarn.get(agent)
      const reason = m?.get(callId)
      m?.delete(callId)
      return reason
    },
  }
}
