import { existsSync } from 'node:fs'
import { record } from '../infra/ledger.js'
import { queueNotice } from '../state/operator-notices.js'
import { SEC_GOAL, parseAnchorSections, sectionBody } from './anchor-sections.js'
import { completedCountOf, currentTodos } from './todo-plan.js'
import { createStallTracker } from './stall-tracker.js'
import { firstUserText, isCheckpointGoal, isRedirect, latestHumanMessage } from './goal-capture.js'
import { readAnchorFile, writeAnchorFile } from './anchor-file-io.js'
import { renderAnchorFile } from './anchor-file-render.js'
import { anchorPathFor } from './anchor-paths.js'
import { anchorState } from './anchor-state.js'

/** First 80 characters of the goal, whitespace-normalised: what a summary must still contain for the goal to count as kept. */
function goalFragment(text) {
  const normalized = String(text ?? '').replace(/\s+/g, ' ').trim()
  return normalized.length <= 80 ? normalized : normalized.slice(0, 80)
}

function newAnchorState(stallSteps) {
  return {
    step: 0, lastPercent: undefined, compactedFlag: false, goalFragment: null,
    stall: createStallTracker({ stallSteps }),
    lastInjectStep: 0, lastStallInject: 0, lastCompleted: 0,
  }
}

/** First step of a session: write the anchor from the FIRST user message (verbatim, while context is still small and the model is sharp). */
function scaffoldAnchor(runtime, { agent, state, path, todos, step }) {
  const session = agent.session
  const goal = firstUserText(session)
  if (!goal) return
  state.goalFragment = goalFragment(goal)
  // F7 (REVIEW-2026-12-16): subagent anchors carry their parent's
  // session id, so cross-session drift tracing is a grep ("which
  // parent spawned this drifted child").
  const parent = session.header?.parentSession
  const ok = writeAnchorFile(path, renderAnchorFile({
    existing: null, goalText: goal, todos, step, now: Date.now(),
    ...(parent ? { lineage: parent } : {}),
  }))
  if (ok) {
    record(session, 'anchor', { reason: 'scaffold', path, step, after: goal, ...(parent ? { lineage: parent } : {}) })
    runtime.info(`cognitex: task anchor scaffolded at ${path}`)
  } else {
    const msg = `cognitex: could not write the task anchor at ${path}`
    runtime.warn(msg)
    record(session, 'anchor', { reason: 'scaffold-write-failed', path, step })
    queueNotice(session, msg)
  }
}

/** Self-heal: a goal that is a compaction checkpoint preamble (early bug scaffolded one) is re-captured from the real first message. */
function recaptureCheckpointGoal(runtime, { agent, state, path, todos, step, existingFile }) {
  const session = agent.session
  const goal = firstUserText(session)
  if (!goal) return
  state.goalFragment = goalFragment(goal)
  const ok = writeAnchorFile(path, renderAnchorFile({ existing: existingFile, goalText: goal, todos, step, now: Date.now() }))
  record(session, 'anchor', { reason: ok ? 'goal-recaptured' : 'goal-recapture-write-failed', path, step, before: existingFile, after: goal })
  runtime.info('cognitex: task anchor goal re-captured (was a checkpoint preamble)')
}

/** At a safe boundary: refresh Current step, success criteria and Updated — never the Goal or the model's Why/decisions, which only the user may change. */
function refreshAnchor({ agent, path, todos, step, existingFile }) {
  const session = agent.session
  const next = renderAnchorFile({ existing: existingFile, goalText: firstUserText(session), todos, step, now: Date.now() })
  if (next === existingFile) return
  const ok = writeAnchorFile(path, next)
  record(session, 'anchor', { reason: ok ? 'refresh' : 'refresh-write-failed', path, step, before: existingFile, after: next })
}

/** Goal follows the user: a NEW human message that is a redirect re-captures the Goal. */
function followUserRedirect(runtime, { agent, state, path, todos, step }) {
  const session = agent.session
  const human = latestHumanMessage(session)
  if (!human || human.seq === state.humanSeq) return
  const first = state.humanSeq === undefined
  state.humanSeq = human.seq
  const current = readAnchorFile(path)
  if (first || current === null) return
  if (!isRedirect(human.text, todos)) {
    record(session, 'anchor', { reason: 'goal-kept-not-redirect', step, path })
  } else if (runtime.settings.anchor.goalReset !== 'auto') {
    record(session, 'anchor', { reason: 'goal-reset-skipped-manual', step, path })
  } else {
    const next = renderAnchorFile({ existing: current, goalText: human.text, resetGoal: true, todos, step, now: Date.now() })
    const ok = writeAnchorFile(path, next)
    if (ok) state.goalFragment = goalFragment(human.text)
    record(session, 'anchor', { reason: ok ? 'goal-reset' : 'goal-reset-write-failed', path, step, before: current, after: next })
    runtime.info('cognitex: task anchor goal re-captured after a user redirect')
  }
}

/** Feed the stall tracker (completed-count frozen). */
function observeStall(state, todos, step) {
  const completed = completedCountOf(todos)
  state.lastCompleted = completed
  // No todo list on the surface (e.g. compaction swept the todo/write
  // events away) is "no plan to measure", not "frozen progress" — a false
  // stall. Only observe when there is an actual list.
  if (Array.isArray(todos)) state.stalled = state.stall.observe(completed, step)
  else state.stalled = false
}

/**
 * Per-step anchor bookkeeping, called from the prepend pre-step listener
 * (so it runs before compaction-basic's pressure check):
 *  - first step of a session: scaffold the file from the FIRST user message;
 *  - at a safe boundary (todo completed / agent idle): refresh the anchor;
 *  - a new human redirect re-captures the Goal;
 *  - every step: feed the stall tracker.
 * @returns {(agent: any, step: number, isBoundary: boolean) => void}
 */
export function createAnchorTick(runtime) {
  const { anchor } = runtime.settings
  return (agent, step, isBoundary) => {
    let state = anchorState.get(agent)
    if (!state) anchorState.set(agent, state = newAnchorState(anchor.stallSteps))
    state.step = step
    const path = anchorPathFor(anchor, agent)
    const todos = currentTodos(agent.session)
    const existingFile = existsSync(path) ? readAnchorFile(path) : null
    const where = { agent, state, path, todos, step, existingFile }
    if (existingFile === null) scaffoldAnchor(runtime, where)
    else if (isCheckpointGoal(sectionBody(parseAnchorSections(existingFile).sections, SEC_GOAL))) recaptureCheckpointGoal(runtime, where)
    else if (isBoundary) refreshAnchor(where)
    followUserRedirect(runtime, where)
    observeStall(state, todos, step)
  }
}
