import { createCompactionGate } from './safe-point.js'

// Module-scoped (W13) so it survives a settings remount.
export const compactionGate = createCompactionGate()
export const lastCompleted = new WeakMap() // agent -> last todo_write completed count
export const atSafePoint = new WeakSet() // agents with a pending safe boundary
