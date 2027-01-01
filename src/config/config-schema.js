import z from '@deepseek-ai/schemastery'
import { ABSOLUTE_BACKSTOP_RATIO, COMPACTION_COOLDOWN_DEFAULTS } from '../compaction/safe-point.js'
import { MASK_DEFAULTS } from '../masking/mask-defaults.js'
import { DEFAULT_READ_TOOLS, DEFAULT_WRITE_TOOLS } from '../masking/tool-names.js'

/**
 * Settings, as the Plugins page sees them. Every key is optional: a missing
 * key means "use the default", and `false` (where allowed) means "off". Extra
 * keys (`prompt`, …) stay legal so hand-edited profiles keep working.
 */
const off = schema => z.union([z.const(false), schema])
// Every field is `.volatile()`: dsh builds settings forms from live fields only.
export const Config = z.object({
  hardRatio: off(z.number().min(0.5).max(0.98)).volatile()
    .description('Compact at ANY step past this share of the window, even mid-task. Default 0.85; false = off.'),
  safePointRatio: off(z.number().min(0.2).max(0.95)).volatile()
    .description('Compact on its own once usage passes this share of the window and a job just finished. Default 0.65; false = never.'),
  compactionCooldown: off(z.object({
    steps: z.natural().min(1),
    minGain: z.number().min(0).max(0.9),
  })).volatile().description(`Skip a compaction when fewer than \`steps\` steps (default ${COMPACTION_COOLDOWN_DEFAULTS.steps}) passed since this chat's last one, or when the last one freed less than \`minGain\` of the window (default ${COMPACTION_COOLDOWN_DEFAULTS.minGain}). Never applies above ${ABSOLUTE_BACKSTOP_RATIO * 100}% usage. false = off.`),
  nudge: off(z.object({
    threshold: z.number().min(0.2).max(0.95),
    within: z.number().min(0.02).max(0.5),
    step: z.number().min(0.01).max(0.25),
  })).volatile().description('Reminders to the agent near the threshold. false = off.'),
  mask: off(z.object({
    afterSteps: z.natural().min(1),
    minChars: z.natural().min(100),
    previewChars: z.natural().min(0),
    batchRatio: z.number().min(0.01).max(0.5),
    dedupeReads: z.boolean(),
    neverMask: z.array(z.string()).default([...MASK_DEFAULTS.neverMask]),
    readTools: z.array(z.string()).default([...DEFAULT_READ_TOOLS]),
    writeTools: z.array(z.string()).default([...DEFAULT_WRITE_TOOLS]),
  })).volatile().description('Hide old, big tool output (recallable). false = never.'),
  bashMaxChars: off(z.natural().min(1000)).volatile().description('Cut one bash result longer than this. Default 8000; false = no cap.'),
  bashCap: z.union([z.const('head-tail'), z.const('errors')]).volatile().description('How a long bash result is cut.'),
  bashCapPatterns: z.string().max(200).volatile().description('Regex for error lines when bashCap is "errors".'),
  maxOutputTokens: off(z.natural().min(1024)).volatile().description('Reply reserve per request. Default 16384; false = leave as is.'),
  summaryMaxTokens: off(z.natural().min(1024)).volatile().description('Force compaction headroom AND summary cap to this value. Default (unset): headroom ~5% of the window, summary cap ~12% (both 4096-16384); false = leave the engine alone.'),
  adaptive: z.union([z.boolean(), z.object({ minSamples: z.natural().min(1) })]).volatile().description('Learn from recall_output which output is safe to hide sooner.'),
  summaryHints: z.union([z.boolean(), z.string()]).volatile().description('Add a short hint telling the summarizer what to keep. false = off.'),
  terseSummary: z.boolean().volatile().description('Swap the compaction instruction for the terse variant (text-only role line, running tallies, copy-only numbers). Default true; false = core instruction.'),
  anchor: off(z.object({
    enabled: z.boolean(),
    dir: z.string(),
    everySteps: z.natural().min(3).max(200),
    stallSteps: z.natural().min(2).max(100),
    goalReset: z.union([z.const('auto'), z.const('manual')]),
    retainDays: z.natural().min(1).max(3650),
  })).volatile().description('Durable goal anchor: a Markdown file outside the conversation holding the verbatim goal + plan, re-injected after compaction and periodically so a long task cannot drift. goalReset: "auto" (default) re-captures the Goal when a new human message is a redirect (old goal kept under Previous goals); "manual" never changes it. retainDays (default 30): anchor files older than this are deleted at startup. false = off.'),
  loopGuard: off(z.object({
    window: z.natural().min(5).max(100),
    warnOn: z.natural().min(2).max(10),
    denyOn: z.natural().min(2).max(10),
    errorRepeats: z.natural().min(2).max(10),
    alternationMin: z.natural().min(3).max(20),
    ignoreTools: z.array(z.string()),
  })).volatile().description('Loop guard v2: warn then deny on repeated (near-)identical calls, alternating A-B-A-B runs, and retrying failed calls. false = off (dsh-loop-breaker v1 does not need to be installed).'),
  prompt: z.object({
    report: z.boolean(),
    dropSections: z.array(z.string()),
    sections: z.dict(z.string()),
    maxSectionChars: off(z.natural().min(1)),
    maxContextChars: off(z.natural().min(1)),
  }).volatile().description('System-prompt assembly: report section sizes, drop/replace sections, cap section/context size.'),
  attribution: z.boolean().volatile().description('Label harness-injected user-role messages (agent instructions, runtime context, subagent results, compaction checkpoints, ...) with their source and "NOT sent by the user", so weak models stop reading repeated injections as user messages. Default true; false = off.'),
})

/** Plain values of a config whose live fields are `Volatile` references (`.get()`); plain configs pass through. */
export function snapshot(config) {
  // Schema keys too: a live field that was unset at load may not be an own key yet.
  const keys = new Set([...Object.keys(Config.dict ?? {}), ...Object.keys(config ?? {})])
  const out = {}
  for (const k of keys) {
    const v = config?.[k]
    const value = typeof v?.get === 'function' ? v.get() : v
    if (value !== undefined) out[k] = value
  }
  return out
}
