import { completedCount, finishedStep } from './safe-point.js'
import { atSafePoint, lastCompleted } from './safe-point-state.js'
import { record } from '../infra/ledger.js'

/**
 * A safe point is any clean boundary where the model is between units of
 * work: a todo item just flipped to completed (mid-turn), or an agent just
 * went idle (end of a turn — the default, so todo-less research sessions
 * still get a boundary). Past `safePointRatio` at a safe point, mask stale
 * output first; summarize only if that was not enough. History is rewritten
 * ONLY at these moments, so the KV prefix cache is invalidated at most once
 * per compaction — never mid-turn by per-step masking. Core's own trigger
 * stays the backstop.
 */
export function registerSafePointBoundaries(runtime) {
  const { ctx, config } = runtime
  // A todo item flipping to completed marks a mid-turn safe boundary.
  if (config.safePointBoundaries?.todo !== false) {
    ctx.on('tools/post-execute', async (exec, _result, next) => {
      if (exec.agent && exec.name === 'todo_write') {
        const done = completedCount(exec.arguments)
        if (finishedStep(lastCompleted.get(exec.agent), done)) {
          atSafePoint.add(exec.agent)
          record(exec.agent.session, 'safe-point', { reason: 'todo-completed', callId: exec.callId, completed: done })
        }
        lastCompleted.set(exec.agent, done)
      }
      return next()
    })
  }

  // An agent going idle is the universal safe boundary: it fires at the end of
  // every turn (the model just produced a full answer and is waiting), and it
  // carries the agent identity for free (the agent-loop fuses `agent` into
  // every agent-scoped event). This is the default boundary — it is what fires
  // for research/analysis sessions that never use todos (the gap that let a
  // session run to a 99.7% emergency compaction). The flag is consumed at the
  // agent's next pre-step, so compaction lands at the start of the following
  // turn, over history that is now fully stale. `agent/status` fires on every
  // transition; only the ->idle edge is a boundary.
  if (config.safePointBoundaries?.idle !== false) {
    ctx.on('agent/status', async ({ status, agent }, next) => {
      if (agent && status === 'idle') {
        atSafePoint.add(agent)
        record(agent.session, 'safe-point', { reason: 'agent-idle' })
      }
      return next()
    })
  }
}
