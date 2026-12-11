import test from 'node:test'
import assert from 'node:assert/strict'
import { gate } from './gate.mjs'

const row = (task, seed, success, extra = {}) => ({ task, window: 1, seed, success, ...extra })
const mk = (task, arr) => arr.map((s, i) => row(task, i + 1, s))

test('promotes when paired mean delta >= minDelta with enough pairs', () => {
  const g = gate(mk('a', [0, 0, 1]), mk('a', [1, 0, 1]))
  assert.equal(g.promote, true); assert.equal(g.pairs, 3)
  assert.ok(Math.abs(g.meanDelta - 1 / 3) < 1e-9)
})
test('rejects when delta below minDelta', () => {
  const g = gate(mk('a', [1, 0, 1]), mk('a', [1, 0, 1]))
  assert.equal(g.promote, false); assert.match(g.reason, /delta/)
})
test('rejects with fewer than minTrials pairs', () => {
  const g = gate(mk('a', [0, 0]), mk('a', [1, 1]))
  assert.equal(g.promote, false); assert.match(g.reason, /pairs/)
})
test('pairs only on matching task|window|seed', () => {
  const g = gate([row('a', 1, 0), row('a', 2, 0), row('a', 3, 0)], [row('a', 1, 1), row('a', 2, 1), row('a', 9, 1)])
  assert.equal(g.pairs, 2); assert.equal(g.promote, false)
})
test('rejects when one task regresses in more than one seed even if mean improves', () => {
  const inc = [...mk('a', [1, 1, 1]), ...mk('b', [0, 0, 0, 0, 0, 0])]
  const cand = [...mk('a', [0, 0, 1]), ...mk('b', [1, 1, 1, 1, 1, 1])]
  const g = gate(inc, cand)
  assert.equal(g.regressions.a, 2); assert.equal(g.promote, false); assert.match(g.reason, /regress/)
})
test('one regressed seed in a task is tolerated', () => {
  const inc = [...mk('a', [1, 1, 1]), ...mk('b', [0, 0, 0])]
  const cand = [...mk('a', [0, 1, 1]), ...mk('b', [1, 1, 1])]
  assert.equal(gate(inc, cand).promote, true)
})
test('excluded rows (invalid/timedOut/contaminated) never form pairs', () => {
  const inc = mk('a', [0, 0, 0]), cand = [row('a', 1, 1, { invalid: true }), row('a', 2, 1), row('a', 3, 1)]
  const g = gate(inc, cand); assert.equal(g.pairs, 2); assert.equal(g.promote, false)
})
test('options override defaults', () => {
  const g = gate(mk('a', [0, 0]), mk('a', [1, 1]), { minTrials: 2, minDelta: 0.5 })
  assert.equal(g.promote, true)
})
