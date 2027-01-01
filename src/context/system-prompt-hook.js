import { describeAssembly, trimAssembly, withSummaryHints } from './prompt-trim.js'
import { errData, record } from '../infra/ledger.js'

/**
 * System prompt (see prompt-trim.js). Nothing is cut unless configured; the
 * size report (once per distinct layout) shows which section names are worth trimming.
 */
export function registerSystemPromptHook(runtime) {
  const { ctx, info } = runtime
  const { prompt, summaryHints } = runtime.settings
  const reported = new Set()
  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const out = await next()
    try {
      if (prompt.report !== false) {
        const line = describeAssembly(out)
        if (!reported.has(line)) {
          reported.add(line)
          record(null, 'system-prompt', { reason: 'assembly-report', line, summaryHints: summaryHints !== null, trimConfigured: Boolean(prompt.dropSections || prompt.sections || prompt.maxSectionChars || prompt.maxContextChars) })
          info(`cognitex: system prompt ${line}`)
        }
      }
      const trimmed = trimAssembly(out, prompt)
      // T7: append AFTER trimming so no prompt.trim config can cut it.
      return summaryHints ? withSummaryHints(trimmed, summaryHints) : trimmed
    } catch (error) {
      record(null, 'error', errData('system-prompt/assemble', error))
      return out
    }
  })
}
