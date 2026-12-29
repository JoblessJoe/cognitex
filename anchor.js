/**
 * anchor.js — the durable goal / plan anchor.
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
 * Pure helpers only; index.js wires them to the session hooks and the file.
 */

<<<<<<< HEAD
import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, chmodSync } from 'node:fs'
=======
import { readFileSync } from 'node:fs'
import { writeFileSafe } from './safefs.js'
>>>>>>> worktree-agent-a9ba7adf9cd92036a
import { dirname, join } from 'node:path'
import { record, errData } from './ledger.js'

/** Max chars of the first user message kept as the verbatim goal. */
export const GOAL_MAX_CHARS = 2_000
/** Default anchor directory, resolved by the caller to ~/.dsh/anchors. */
export const ANCHOR_DIR_DEFAULT = 'anchors'

/** Section headings, in canonical file order. */
export const SEC_GOAL = 'Goal (verbatim — do not paraphrase)'
export const SEC_WHY = 'Why this task exists'
export const SEC_SUCCESS = 'Success criteria'
export const SEC_CURRENT = 'Current step'
export const SEC_DECISIONS = 'Key decisions'
export const SEC_UPDATED = 'Updated'
/** Bounded history of earlier goals (kept after a redirect; never injected). */
export const SEC_PREVIOUS = 'Previous goals'
export const PREVIOUS_GOALS_MAX = 5

const SECTION_ORDER = [SEC_GOAL, SEC_WHY, SEC_SUCCESS, SEC_CURRENT, SEC_DECISIONS, SEC_UPDATED]

/** Source kinds that are harness-injected, not the human's actual message. */
const SYNTHETIC_SOURCES = new Set([
  'agent-instructions', 'repeat-tool-reminder', 'tool-compact-now',
  'time-context',       // dsh time-context plugin: "Time sampled while preparing turn..."
  'session-reference',  // dsh session-reference plugin
  'tmux-context',       // dsh tmux-context plugin
  'cognitex-anchor',    // our own post-compaction injection: never the goal (REVIEW-2026-12-16 B3)
])

/**
 * Compaction checkpoints arrive as ordinary user messages whose first text
 * block opens with this framing (compaction-basic CHECKPOINT_PREAMBLE). They
 * are harness-injected too — and a checkpoint must never become the anchor's
 * "goal", or the anchor paraphrases the paraphrase.
 */
const CHECKPOINT_MARKER = 'This is an automatically generated checkpoint'

/**
 * The structural source kind dsh puts on a concrete compaction checkpoint
 * (`@deepseek-ai/dsh-compaction`'s `compact-checkpoint` marker). Checked
 * BEFORE the text framing, which a prompt rewording could change.
 */
const CHECKPOINT_SOURCE_KIND = 'compact-checkpoint'

/** The source kind dsh puts on a real human prompt (sdk/server.ts). */
export const HUMAN_SOURCE_KIND = 'user'

/**
 * The attribution prefix every anchor injection carries. Exported so other
 * modules can recognize (and skip) our own injected text — e.g. the goal
 * survival check, which must not count an earlier anchor injection as
 * evidence that the goal survived a compaction (REVIEW-2026-12-16 B2).
 */
export const ANCHOR_NOTICE = '[task anchor — harness-injected system notice; NOT sent by the user]'

/**
 * The anchor file path for a session id.
 * @param {string} dir anchor directory (e.g. ~/.dsh/anchors)
 * @param {string} sessionId
 */
export function anchorPath(dir, sessionId) {
  // Session ids are filesystem-safe in dsh, but be defensive anyway.
  const safe = String(sessionId).replace(/[^a-zA-Z0-9._-]/g, '_')
  return join(dir, `${safe}.md`)
}

/**
 * The first human user message's text on the session surface — the goal.
 * Resolution order:
 *   1. a message whose source kind is `user` (what current dsh puts on human
 *      prompts) — an allowlist, strictly safer than a denylist of every
 *      synthetic kind other plugins might add;
 *   2. otherwise the first message that is not a known synthetic baseline
 *      (sessions from older dsh, which did not tag sources);
 *   3. otherwise the first synthetic message (last resort, old behaviour).
 * Compaction checkpoints are skipped structurally (source kind) and by text
 * framing, and are never the goal — not even as the last resort.
 * @param {{ surface: { nodes: Iterable<number> }, eventAt: (s:number)=>any, deriveEventMessage: (e:any)=>any }} session
 * @returns {string | null}
 */
export function firstUserText(session) {
  /** @type {string | null} */
  let fallback = null
  /** @type {string | null} */
  let firstNonSynthetic = null
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (event?.type !== 'user/message') continue
    const message = session.deriveEventMessage(event)
    if (!message || !Array.isArray(message.content)) continue
    const text = message.content
      .filter(b => b?.type === 'text' && typeof b.text === 'string')
      .map(b => b.text).join('\n').trim()
    if (!text) continue
    const kind = message.source?.kind
    // Compaction checkpoints are never the goal, even as a fallback.
    if (kind === CHECKPOINT_SOURCE_KIND || text.startsWith(CHECKPOINT_MARKER)) continue
    // Our own anchor injections are never the goal — not even as the last
    // resort: an anchor injection IS a (truncated, one-lined) paraphrase of
    // the goal, and capturing it would recreate the paraphrase-of-the-
    // paraphrase failure the anchor exists to prevent (REVIEW-2026-12-16 B3).
    if (kind === 'cognitex-anchor') continue
    // Allowlist: an explicitly human message is the goal, full stop.
    if (kind === HUMAN_SOURCE_KIND) return text
    const synthetic = (kind !== undefined && SYNTHETIC_SOURCES.has(kind)) || message.source?.baseline === true
    if (synthetic) {
      if (fallback === null) fallback = text
      continue
    }
    if (firstNonSynthetic === null) firstNonSynthetic = text
  }
  return firstNonSynthetic ?? fallback
}

/**
 * The most recent HUMAN message (source kind `user`) with its seq, or null.
 * Sessions from old dsh that do not tag sources never match: no redirect
 * detection there (the first-message goal simply stays).
 * @returns {{ seq: number, text: string } | null}
 */
export function latestHumanMessage(session) {
  let found = null
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (event?.type !== 'user/message') continue
    const message = session.deriveEventMessage(event)
    if (message?.source?.kind !== HUMAN_SOURCE_KIND || !Array.isArray(message.content)) continue
    const text = message.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n').trim()
    if (text && !text.startsWith(CHECKPOINT_MARKER)) found = { seq, text }
  }
  return found
}

// ponytail: keyword rule, English only; upgrade to a model-free classifier if it misfires.
const REDIRECT_RE = /\b(instead|new task|never ?mind|forget (that|it|this|about)|scrap (that|this)|change of plan|switch to|different (task|thing)|stop (that|this|doing)|let'?s (now )?(do|work on|move on))\b/i

/**
 * Is a NEW human message a goal change? Deterministic: explicit redirect
 * words, or every todo already completed (the old plan is done, so the next
 * message starts new work).
 */
export function isRedirect(text, todos) {
  if (REDIRECT_RE.test(String(text ?? ''))) return true
  return Array.isArray(todos) && todos.length > 0 && todos.every(t => t?.status === 'completed')
}

/**
 * The latest todo list (last-write-wins) from `todo/write` events on the surface.
 * Mirrors the `todos` session projection but works on the raw event stream so the
 * helper stays testable with a minimal fake session.
 * @param {any} session
 * @returns {{ content: string, status: string }[] | null}
 */
export function currentTodos(session) {
  let todos = null
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (event?.type !== 'todo/write') continue
    if (Array.isArray(event.data?.todos)) todos = event.data.todos
  }
  return todos
}

/** Number of completed todos (0 on bad input); same rule as safe-point.js. */
export function completedCountOf(todos) {
  return Array.isArray(todos) ? todos.filter(t => t?.status === 'completed').length : 0
}

/** The active (in_progress) todos, or the first pending one, else null. */
export function currentStep(todos) {
  if (!Array.isArray(todos)) return null
  return todos.find(t => t?.status === 'in_progress') ?? todos.find(t => t?.status === 'pending') ?? null
}

/**
 * Split an anchor file into ordered `{ name, body }` sections. Text before the
 * first `## ` heading is the preamble (kept, re-emitted first).
 * @param {string} text
 */
export function parseAnchorSections(text) {
  const lines = String(text ?? '').split('\n')
  const preamble = []
  /** @type {{name:string, body:string[]}[]} */
  const sections = []
  let cur = null
  for (const line of lines) {
    const m = /^##\s+(.*)$/.exec(line)
    if (m) {
      cur = { name: m[1].trim(), body: [] }
      sections.push(cur)
    } else if (cur) {
      cur.body.push(line)
    } else {
      preamble.push(line)
    }
  }
  return { preamble: preamble.join('\n').trim(), sections }
}

/** Look up a section's trimmed body by name (or '' if absent). */
export function sectionBody(sections, name) {
  const s = sections.find(x => x.name === name)
  return s ? s.body.join('\n').trim() : ''
}

const WHY_TEMPLATE =
  '_(model: fill in one or two sentences at the first safe point — what outcome '
  + 'this serves and what "done" looks like. The user can edit this.)_'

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

  // Goal: verbatim, only ever written once (first write wins; never paraphrased later).
  // Self-heal: a goal that is actually a compaction checkpoint preamble (an
  // early-version bug scaffolded one) is treated as empty and re-captured.
  // Only when a replacement exists — a substring match alone must never erase
  // the only durable copy of the goal (2026-12-27 review).
  let goal = get(SEC_GOAL)
  if (isCheckpointGoal(goal) && goalText) goal = ''
  let previous = sectionBody(sections, SEC_PREVIOUS).split('\n').filter(l => l.startsWith('- '))
  if (resetGoal && goalText && goal && truncate(goalText, GOAL_MAX_CHARS) !== goal) {
    previous = [`- ${oneLine(goal, 300)}`, ...previous].slice(0, PREVIOUS_GOALS_MAX)
    goal = ''
  }
  if (!goal && goalText) goal = truncate(goalText, GOAL_MAX_CHARS)

  // Why / decisions: preserve whatever is there; fill the template only if empty.
  let why = get(SEC_WHY)
  if (!why || why === WHY_TEMPLATE) why = WHY_TEMPLATE
  const decisions = get(SEC_DECISIONS)

  // Success criteria: regenerate from todos unless the user wrote their own.
  let success = get(SEC_SUCCESS)
  const derived = deriveSuccess(todos)
  if (!success || success.startsWith('- _(derived')) success = derived

  // Current step: always derived from the live todo list.
  const active = currentStep(todos)
  const current = active
    ? `- **${active.content}**${active.status === 'in_progress' ? ' *(in progress)*' : ''}`
    : '_(no active todo — finish or update the plan)_'

  const updated = `step ${step} · ${new Date(now).toISOString()}${percentUsed !== undefined ? ` · context ${Math.round(percentUsed)}%` : ''}`

  const out = []
  // The preamble may carry a stale "# Task anchor" heading from a previous
  // render; drop it so re-renders never stack duplicate headings.
  let preambleBody = preamble.replaceAll(/^#\s*Task anchor\s*$/gm, '').trim()
  // F7: subagent lineage — a `- parent session: <id>` line in the preamble
  // (so it survives every re-render). Set on scaffold; never changed after.
  if (lineage) {
    const line = `- parent session: ${lineage}`
    preambleBody = preambleBody
      ? preambleBody.replace(/^- parent session: \S+$/m, line) || `${preambleBody}\n${line}`
      : line
  }
  if (preambleBody) out.push(preambleBody, '')
  out.push(`# Task anchor`, '')
  pushSection(out, SEC_GOAL, goal || '_(unavailable)_')
  pushSection(out, SEC_WHY, why)
  pushSection(out, SEC_SUCCESS, success)
  pushSection(out, SEC_CURRENT, current)
  pushSection(out, SEC_DECISIONS, decisions || '- _(none recorded)_')
  pushSection(out, SEC_UPDATED, updated)
  // Preserve non-canonical sections (2026-12-27 review): a Goal body that
  // contains its own `## ` headings re-parses into extra sections, and a user
  // may hand-edit any section in — dropping them on every re-render would
  // silently lose content. They keep their file order, appended after the
  // canonical six.
  if (previous.length) pushSection(out, SEC_PREVIOUS, previous.join('\n'))
  for (const section of sections) {
    if (!SECTION_ORDER.includes(section.name) && section.name !== SEC_PREVIOUS) pushSection(out, section.name, section.body.join('\n').trim())
  }
  return out.join('\n') + '\n'
}

/** A stored goal that IS a checkpoint preamble (leading, not merely mentioning the phrase). */
export function isCheckpointGoal(goal) {
  return String(goal ?? '').trimStart().startsWith(CHECKPOINT_MARKER)
}

function pushSection(out, name, body) {
  out.push(`## ${name}`, body.trim(), '')
}

/**
 * Replace (or append) ONE section's body in an anchor file's text, keeping
 * every other section byte-identical and the canonical order. The Goal section
 * is refused here — it stays plugin-written and verbatim (the model may not
 * paraphrase its own goal; that is the failure the anchor exists to prevent).
 * Pure; used by the `anchor_update` tool (REVIEW-2026-12-16 F1). Unknown
 * section names are refused too, so the file's shape can never drift.
 * @param {string} text - the current anchor file text.
 * @param {string} name - one of SEC_WHY / SEC_SUCCESS / SEC_DECISIONS.
 * @param {string} body - the new section body (trimmed; may be '').
 * @returns {{ ok: true, text: string } | { ok: false, reason: string }}
 */
export function replaceAnchorSection(text, name, body) {
  const editable = new Set([SEC_WHY, SEC_SUCCESS, SEC_DECISIONS])
  if (!editable.has(name)) {
    return { ok: false, reason: `"${name}" is not an editable section; editable: ${[...editable].map(s => `"${s}"`).join(', ')}. The Goal section is verbatim and plugin-managed.` }
  }
  const { preamble, sections } = parseAnchorSections(text)
  if (!sections.some(s => s.name === name)) {
    return { ok: false, reason: `section "${name}" is not present in the anchor file` }
  }
  const out = []
  const preambleBody = preamble.replaceAll(/^#\s*Task anchor\s*$/gm, '').trim()
  if (preambleBody) out.push(preambleBody, '')
  out.push(`# Task anchor`, '')
  for (const section of SECTION_ORDER) {
    const value = section === name ? String(body).trim() : sectionBody(sections, section)
    pushSection(out, section, value ?? '')
  }
  // Non-canonical sections survive too (2026-12-27 review), same rule as
  // renderAnchorFile.
  for (const section of sections) {
    if (!SECTION_ORDER.includes(section.name)) pushSection(out, section.name, section.body.join('\n').trim())
  }
  return { ok: true, text: out.join('\n') + '\n' }
}

function deriveSuccess(todos) {
  if (!Array.isArray(todos) || todos.length === 0) return '- _(derived from the todo list once one exists)_'
  return todos
    .filter(t => t?.status !== 'completed')
    .map(t => `- ${t.content}${t.status === 'in_progress' ? ' *(now)*' : ''}`)
    .join('\n') || '- _(all todos completed)_'
}

function truncate(text, max) {
  const t = String(text).trim()
  return t.length <= max ? t : `${t.slice(0, max)} … [truncated]`
}

/**
 * The compact text injected into context. Kept short (~100-150 tokens) and
 * placed at the END of the message batch (U-curve: edges get attention).
 *
 * @param {string | null} fileText - current anchor file text.
 * @param {object} o
 * @param {'compaction' | 'periodic' | 'stall'} o.mode
 * @param {number} [o.stalledSteps] - for mode 'stall': steps since progress.
 * @param {number} [o.completed] - for mode 'stall': frozen completed count.
 */
export function renderAnchorInjection(fileText, { mode, stalledSteps, completed }) {
  const { sections } = parseAnchorSections(fileText ?? '')
  const goal = oneLine(sectionBody(sections, SEC_GOAL), 300)
  // Attribution first: weak session models read an unframed `[task anchor]`
  // user-role message as the human talking ("the user resent the same
  // message" — observed 2026-12-12, session b00037d3). Say who/what it is
  // before any content so it is never misattributed.
  const notice = ANCHOR_NOTICE
  if (mode === 'stall') {
    return `${notice} No plan progress for ${stalledSteps ?? '?'} steps (completed count frozen at ${completed ?? '?'}). `
      + `Goal: ${goal || '(see anchor file)'}. `
      + `Re-read the anchor. Either the plan is wrong (update it), the approach is not working (change it), or you should ask the user. Do not repeat failed actions.`
  }
  const lead = mode === 'compaction'
    ? `${notice} context was just compacted; this is the durable goal`
    : notice
  return `${lead}. Goal: ${goal || '(see anchor file)'}. `
    + `Continue with the next pending step; do not redo completed steps, and do not drift from the goal.`
}

function oneLine(text, max) {
  const t = String(text ?? '').replace(/\s+/g, ' ').replace(/^-\s*/, '').trim()
  if (!t || t.startsWith('_(none') || t.startsWith('_(no ') || t.startsWith('_(unavailable')) return ''
  return t.length <= max ? t : `${t.slice(0, max)}…`
}

/**
 * Write the anchor file (mkdir -p the directory). Atomic: write to a temp
 * file then rename, so a crash mid-write can never leave a truncated anchor —
 * the one durable artifact the whole plugin guarantees (REVIEW-2026-12-16 B8).
 * Never throws: a failed write must not break the turn — the caller logs and
 * continues with the in-memory path.
 * @returns {boolean} whether the write succeeded.
 */
export function writeAnchorFile(path, text) {
  try {
<<<<<<< HEAD
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    chmodSync(dirname(path), 0o700)
    writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, path)
=======
    writeFileSafe(path, text)
>>>>>>> worktree-agent-a9ba7adf9cd92036a
    return true
  } catch (error) {
    record(null, 'error', errData('writeAnchorFile', error, { path }))
    return false
  }
}

/** Read the anchor file, or null when absent/unreadable. */
export function readAnchorFile(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') record(null, 'error', errData('readAnchorFile', error, { path }))
    return null
  }
}

/**
 * Per-agent stall tracker. Progress = the completed-todo count going UP.
 * A count that stops moving for `stallSteps` steps trips the stall flag (once,
 * until progress resumes). Mirrors safe-point.js's finishedStep rule.
 */
export function createStallTracker({ stallSteps = 8 } = {}) {
  let lastCompleted = 0
  let lastProgressStep = null
  let lastStep = 0
  let tripped = false
  return {
    /** @param {number} completed @param {number} step */
    observe(completed, step) {
      lastStep = step
      if (lastProgressStep === null) lastProgressStep = step // baseline: first observation
      if (completed > lastCompleted) {
        lastCompleted = completed
        lastProgressStep = step
        tripped = false
        return false
      }
      if (!tripped && step - lastProgressStep >= stallSteps) tripped = true
      return tripped
    },
    get tripped() { return tripped },
    /** Steps since the last completed-count increase (0 when not tripped). */
    get stalledSteps() { return tripped ? lastStep - lastProgressStep : 0 },
  }
}