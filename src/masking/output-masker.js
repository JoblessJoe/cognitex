import { createMaskSelfCheck } from './mask-self-check.js'
import { curateOutputs } from './curate-outputs.js'
import { maskStaleOutput } from './mask-stale-output.js'

/**
 * Masking of old tool output: the automatic batch at compaction time
 * (`maskStale`) and the model-callable mid-task drop (`curate`). Both share
 * one first-use integrity self-check.
 */
export function createOutputMasker(runtime) {
  const selfCheck = createMaskSelfCheck()
  return {
    maskStale: (agent, contextWindow, force) => maskStaleOutput(runtime, selfCheck, agent, contextWindow, force),
    curate: (agent, args) => curateOutputs(runtime, selfCheck, agent, args),
  }
}
