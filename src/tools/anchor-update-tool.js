import { defineTool } from '@deepseek-ai/dsh-tools'
import { SEC_DECISIONS, SEC_SUCCESS, SEC_WHY, replaceAnchorSection } from '../anchor/anchor-sections.js'
import { readAnchorFile, writeAnchorFile } from '../anchor/anchor-file-io.js'
import { anchorPathFor } from '../anchor/anchor-paths.js'
import { record } from '../infra/ledger.js'

const ANCHOR_UPDATE_DESCRIPTION =
  'Update YOUR OWN task anchor — the small file that keeps your goal and plan alive across '
  + 'compactions. Use it when the plan is wrong, when you learn a decision worth remembering, or '
  + 'when "done" becomes clearer: write the new state down so a future compaction cannot lose it. '
  + 'Sections: "why" (what outcome this task serves), "success" (what done looks like), "decisions" '
  + '(key decisions and their rationale). The text REPLACES the chosen section — there is no append '
  + 'mode, so include any old lines you want to keep (read the anchor file first if unsure). The '
  + 'Goal section is verbatim and plugin-managed — you cannot and must not change it.'

/** Applies the model's new text to one anchor section; returns `{ updated: true, section }` or `{ updated: false, reason }`. */
function updateAnchorSection(runtime, agent, args, callId) {
  const { anchor } = runtime.settings
  if (!anchor.enabled) {
    return { updated: false, reason: 'the task anchor is disabled (anchor: false)' }
  }
  const path = anchorPathFor(anchor, agent)
  const existing = readAnchorFile(path)
  if (existing === null) {
    return { updated: false, reason: `no anchor file yet at ${path} (it is scaffolded at the first step)` }
  }
  const name = { why: SEC_WHY, success: SEC_SUCCESS, decisions: SEC_DECISIONS }[args.section]
  const result = replaceAnchorSection(existing, name, args.text)
  if (!result.ok) return { updated: false, reason: result.reason }
  if (!writeAnchorFile(path, result.text)) {
    record(agent.session, 'anchor', { reason: 'model-update-write-failed', section: args.section, callId, path })
    return { updated: false, reason: 'the anchor file could not be written (disk error?)' }
  }
  record(agent.session, 'anchor', { reason: 'model-update', section: args.section, callId, before: existing, after: result.text })
  runtime.info(`cognitex: anchor section "${args.section}" updated by the model`)
  return { updated: true, section: args.section }
}

/** Registers `anchor_update`: the model edits its own task-anchor sections (never the Goal). */
export function registerAnchorUpdateTool(runtime) {
  runtime.ctx.tools.register(defineTool({
    name: 'anchor_update',
    description: ANCHOR_UPDATE_DESCRIPTION,
    parameters: {
      section: {
        type: 'string',
        required: true,
        enum: ['why', 'success', 'decisions'],
        description: 'Which anchor section to write: "why" (what outcome this serves), "success" (what done looks like), or "decisions" (key decisions + rationale, append-oriented).',
      },
      text: {
        type: 'string',
        required: true,
        description: 'The new body for that section (Markdown bullets encouraged). It REPLACES the section — there is no append mode, so include any old lines you want to keep (the anchor file is a regular file; read it first if unsure).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          updated: { type: 'boolean', required: true },
          section: { type: 'string' },
          reason: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.updated
          ? `Anchor section "${value.section}" updated.`
          : `Anchor not updated: ${value.reason ?? 'unknown reason'}`,
      }],
    },
    async execute(args, exec) {
      if (!exec.agent) throw new Error('anchor_update requires an owning agent session')
      return updateAnchorSection(runtime, exec.agent, args, exec.callId)
    },
  }))
}
