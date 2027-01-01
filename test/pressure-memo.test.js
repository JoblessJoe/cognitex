import './helpers/test-home.js'
import assert from 'node:assert/strict'

// pressure memo: same seq = cached state, new seq = re-read; stateOf is only
// called on cache misses.
{
  const { pressureStateOf } = await import('../src/state/pressure-state.js')
  let calls = 0
  const projections = { stateOf: (_s, key) => { calls += 1; assert.equal(key, 'contextPressure'); return { contextWindow: 1000 } } }
  const session = { id: 's1', seq: 10 }
  assert.deepEqual(pressureStateOf(projections, session), { contextWindow: 1000 }, 'first read goes through')
  assert.equal(calls, 1)
  pressureStateOf(projections, session)
  pressureStateOf(projections, session)
  assert.equal(calls, 1, 'same seq: no extra stateOf')
  session.seq = 11
  pressureStateOf(projections, session)
  assert.equal(calls, 2, 'new seq: re-reads')
  const other = { id: 's2', seq: 5 }
  pressureStateOf(projections, other)
  assert.equal(calls, 3, 'other session: independent entry')
  console.log('pressure memo ok')
}
