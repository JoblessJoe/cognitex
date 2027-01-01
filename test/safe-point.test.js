import './helpers/test-home.js'
import { step } from './helpers/session-doubles.js'
import assert from 'node:assert/strict'
import { completedCount, finishedStep, overSafePointRatio } from '../src/compaction/safe-point.js'

console.log('safe-point: completed count, step detection, ratio gate...')
{
  const todos = s => ({ todos: s.map(status => ({ content: 'x', status })) })
  assert.equal(completedCount(todos(['completed', 'in_progress', 'completed'])), 2)
  assert.equal(completedCount(undefined), 0)
  assert.equal(completedCount({ todos: 'nope' }), 0)
  assert.equal(finishedStep(undefined, 1), true, 'first completion counts')
  assert.equal(finishedStep(1, 1), false, 'status-only rewrite is not a finished step')
  assert.equal(finishedStep(3, 0), false, 'new list resets, not a step')
  assert.equal(overSafePointRatio({ available: true, percentUsed: 55 }, 0.5), true)
  assert.equal(overSafePointRatio({ available: true, percentUsed: 40 }, 0.5), false)
  assert.equal(overSafePointRatio({ available: true, usedTokens: 9 }, 0.5), false, 'unknown window -> no')
  assert.equal(overSafePointRatio({ available: false }, 0.5), false)
}


// ---- Workstream E: compaction cooldown, ghost busy, LRU, merge-on-save, terse restore ----
{
  const { createCompactionGate, ABSOLUTE_BACKSTOP_RATIO } = await import('../src/compaction/safe-point.js')
  // 32k window, big fixed prompt: usage stays over the ratio after every compaction (frees ~5%).
  // Driven like the pre-step: tick every step; compact when over ratio and the gate allows.
  const gate = createCompactionGate()
  let compactions = 0
  const skips = []
  for (let step = 1; step <= 30; step++) {
    gate.tick('s32k')
    const percent = 80 // always over the 65% ratio, below the 95% backstop
    const g = gate.check('s32k', percent)
    if (g.skip) { skips.push(g.reason); continue }
    compactions++
    gate.done('s32k', 0.05)
  }
  assert.ok(compactions <= Math.ceil(30 / 6), `at most one compaction per 6 steps, got ${compactions}`)
  assert.ok(skips.includes('cooldown') && skips.includes('low-gain'), 'skips carry a reason')
  // hard backstop is never skipped
  gate.done('s32k', 0.01); gate.tick('s32k')
  assert.equal(gate.check('s32k', ABSOLUTE_BACKSTOP_RATIO * 100).skip, false)
  // good gain: only the cooldown applies
  const g2 = createCompactionGate()
  g2.tick('a'); g2.done('a', 0.4)
  assert.equal(g2.check('a', 80).reason, 'cooldown')
  for (let i = 0; i < 6; i++) g2.tick('a')
  assert.equal(g2.check('a', 80).skip, false, 'cooldown over + good gain -> allowed')
  console.log('E cooldown ok')
}
