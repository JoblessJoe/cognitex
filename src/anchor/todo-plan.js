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

export function deriveSuccess(todos) {
  if (!Array.isArray(todos) || todos.length === 0) return '- _(derived from the todo list once one exists)_'
  return todos
    .filter(t => t?.status !== 'completed')
    .map(t => `- ${t.content}${t.status === 'in_progress' ? ' *(now)*' : ''}`)
    .join('\n') || '- _(all todos completed)_'
}
