/**
 * the durable goal / plan anchor (overview of the src/anchor modules).
 *
 * Why this exists: the conversation's own compaction checkpoint
 * (compaction-basic's COMPACTION_INSTRUCTION) is written by the *weak session
 * model itself*, and `selectCompactableRange` picks what to summarize purely by
 * token position with no source.kind filter — so the user's original goal is no
 * more protected than any chatter and gets paraphrased away. The result is the
 * "agent starts doing random stuff" failure: the goal and the *why* of the task
 * erode, mostly *between* compactions.
 *
 * The anchor moves the goal OUTSIDE the conversation: a small Markdown file the
 * degraded model cannot rewrite, captured at session start (while context is
 * small and the model is sharp), re-injected on a schedule so it never goes
 * stale, and checked for survival after every compaction. Checkpoint/summaryHints
 * tuning stays as defense-in-depth; this file is the actual guarantee.
 *
 * Division of labour:
 *   - Goal        — plugin-scaffolded, VERBATIM, never changed after creation.
 *   - Why / Success criteria / Key decisions — model- and user-edited; the
 *     plugin preserves whatever is in the file (it re-reads on every update) and
 *     only ever fills an empty template.
 *   - Current step / Updated — derived from the todo list; plugin-regenerated.
 *
 * Pure helpers live in this directory; register-anchor-hooks.js wires them to
 * the session hooks and the file.
 */

import { isCheckpointGoal } from './goal-capture.js'
import {
  PREVIOUS_GOALS_MAX, SECTION_ORDER, SEC_CURRENT, SEC_DECISIONS, SEC_GOAL, SEC_PREVIOUS, SEC_SUCCESS, SEC_UPDATED, SEC_WHY,
  parseAnchorSections, pushSection, sectionBody,
} from './anchor-sections.js'
import { oneLine, truncate } from './anchor-text.js'
import { currentStep, deriveSuccess } from './todo-plan.js'

/** Max chars of the first user message kept as the verbatim goal. */
export const GOAL_MAX_CHARS = 2_000

const WHY_TEMPLATE =
  '_(model: fill in one or two sentences at the first safe point — what outcome '
  + 'this serves and what "done" looks like. The user can edit this.)_'

/**
 * The Goal and the bounded list of earlier goals.
 * Goal: verbatim, only ever written once (first write wins; never paraphrased later).
 * Self-heal: a goal that is actually a compaction checkpoint preamble (an
 * early-version bug scaffolded one) is treated as empty and re-captured.
 * Only when a replacement exists — a substring match alone must never erase
 * the only durable copy of the goal (2026-12-27 review).
 */
function resolveGoal(sections, goalText, resetGoal) {
  let goal = sectionBody(sections, SEC_GOAL)
  if (isCheckpointGoal(goal) && goalText) goal = ''
  let previous = sectionBody(sections, SEC_PREVIOUS).split('\n').filter(l => l.startsWith('- '))
  if (resetGoal && goalText && goal && truncate(goalText, GOAL_MAX_CHARS) !== goal) {
    previous = [`- ${oneLine(goal, 300)}`, ...previous].slice(0, PREVIOUS_GOALS_MAX)
    goal = ''
  }
  if (!goal && goalText) goal = truncate(goalText, GOAL_MAX_CHARS)
  return { goal, previous }
}

/** Current step: always derived from the live todo list. */
function describeCurrentStep(todos) {
  const active = currentStep(todos)
  return active
    ? `- **${active.content}**${active.status === 'in_progress' ? ' *(in progress)*' : ''}`
    : '_(no active todo — finish or update the plan)_'
}

/**
 * The text above the `# Task anchor` heading. It may carry a stale heading
 * from a previous render; drop it so re-renders never stack duplicate
 * headings. F7: subagent lineage — a `- parent session: <id>` line (so it
 * survives every re-render). Set on scaffold; never changed after.
 */
function renderPreamble(preamble, lineage) {
  let preambleBody = preamble.replaceAll(/^#\s*Task anchor\s*$/gm, '').trim()
  if (lineage) {
    const line = `- parent session: ${lineage}`
    preambleBody = preambleBody
      ? preambleBody.replace(/^- parent session: \S+$/m, line) || `${preambleBody}\n${line}`
      : line
  }
  return preambleBody
}

/**
 * Preserve non-canonical sections (2026-12-27 review): a Goal body that
 * contains its own `## ` headings re-parses into extra sections, and a user
 * may hand-edit any section in — dropping them on every re-render would
 * silently lose content. They keep their file order, appended after the
 * canonical six.
 */
function pushExtraSections(out, sections, previous) {
  if (previous.length) pushSection(out, SEC_PREVIOUS, previous.join('\n'))
  for (const section of sections) {
    if (!SECTION_ORDER.includes(section.name) && section.name !== SEC_PREVIOUS) pushSection(out, section.name, section.body.join('\n').trim())
  }
}

/**
 * Build the full anchor Markdown. Preserves any existing Why / Success /
 * decisions the model or user already wrote; (re)generates Goal (verbatim,
 * first write only), Current step, and Updated.
 *
 * @param {object} p
 * @param {string | null} p.existing - current file text, or null on first write.
 * @param {string | null} p.goalText - the verbatim first user message.
 * @param {{content:string,status:string}[] | null} p.todos
 * @param {number} p.step - current step number.
 * @param {number} p.now - epoch ms.
 * @param {string} [p.lineage] - parent session id (subagents only; F7).
 * @param {number} [p.percentUsed] - context usage percent, for the Updated line.
 * @param {boolean} [p.resetGoal] - replace the Goal with goalText (user redirect); the old one moves to Previous goals.
 */
export function renderAnchorFile({ existing, goalText, todos, step, now, lineage, percentUsed, resetGoal }) {
  const { preamble, sections } = parseAnchorSections(existing)
  const get = name => sectionBody(sections, name)
  const { goal, previous } = resolveGoal(sections, goalText, resetGoal)

  // Why / decisions: preserve whatever is there; fill the template only if empty.
  let why = get(SEC_WHY)
  if (!why || why === WHY_TEMPLATE) why = WHY_TEMPLATE
  const decisions = get(SEC_DECISIONS)

  // Success criteria: regenerate from todos unless the user wrote their own.
  let success = get(SEC_SUCCESS)
  if (!success || success.startsWith('- _(derived')) success = deriveSuccess(todos)

  const updated = `step ${step} · ${new Date(now).toISOString()}${percentUsed !== undefined ? ` · context ${Math.round(percentUsed)}%` : ''}`

  const out = []
  const preambleBody = renderPreamble(preamble, lineage)
  if (preambleBody) out.push(preambleBody, '')
  out.push(`# Task anchor`, '')
  pushSection(out, SEC_GOAL, goal || '_(unavailable)_')
  pushSection(out, SEC_WHY, why)
  pushSection(out, SEC_SUCCESS, success)
  pushSection(out, SEC_CURRENT, describeCurrentStep(todos))
  pushSection(out, SEC_DECISIONS, decisions || '- _(none recorded)_')
  pushSection(out, SEC_UPDATED, updated)
  pushExtraSections(out, sections, previous)
  return out.join('\n') + '\n'
}
