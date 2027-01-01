import './helpers/test-home.js'
import { makeSession, alwaysBalanced, neverBalanced } from './helpers/session-doubles.js'
import assert from 'node:assert/strict'
import { selectCompactableRange } from '../src/compaction/select-range.js'

console.log('1) empty surface -> null...')
assert.equal(selectCompactableRange(makeSession([]), alwaysBalanced), null)

console.log('2) system head only, nothing else -> null...')
assert.equal(
  selectCompactableRange(makeSession([{ type: 'system/message' }]), alwaysBalanced),
  null,
)

console.log('3) system head + 4 messages, always balanced -> excludes head and last node...')
{
  const session = makeSession([
    { type: 'system/message' },
    { type: 'user/message' },
    { type: 'assistant/message' },
    { type: 'user/message' },
    { type: 'assistant/message' },
  ])
  const range = selectCompactableRange(session, alwaysBalanced)
  assert.deepEqual(range, { start: 1, end: 3 }, 'keeps seq 0 (system head) and seq 4 (last node) out')
}

console.log('4) no system head -> range can start at seq 0...')
{
  const session = makeSession([
    { type: 'user/message' },
    { type: 'assistant/message' },
    { type: 'user/message' },
  ])
  const range = selectCompactableRange(session, alwaysBalanced)
  assert.deepEqual(range, { start: 0, end: 1 })
}

console.log('5) walks back past unbalanced boundaries to the nearest balanced one...')
{
  const session = makeSession([
    { type: 'system/message' },
    { type: 'user/message' },
    { type: 'assistant/message' }, // seq 2 - only balanced boundary
    { type: 'tool/call' },
    { type: 'tool/result' },
    { type: 'assistant/message' },
  ])
  const balancedOnlyAtTwo = (_session, seq) => seq === 2
  const range = selectCompactableRange(session, balancedOnlyAtTwo)
  assert.deepEqual(range, { start: 1, end: 1 })
}

console.log('6) never balanced before the head -> null...')
{
  const session = makeSession([
    { type: 'system/message' },
    { type: 'user/message' },
    { type: 'assistant/message' },
  ])
  assert.equal(selectCompactableRange(session, neverBalanced), null)
}

console.log('7) only one non-head node -> null (the single node is always retained)...')
{
  const session = makeSession([
    { type: 'system/message' },
    { type: 'user/message' },
  ])
  assert.equal(selectCompactableRange(session, alwaysBalanced), null)
}


console.log('13) budget: keeps a recent tail of >= retainTokens...')
{
  // head + 6 nodes of 10 tokens each; keep >= 25 -> last 3 retained
  const session = makeSession([{ type: 'system/message' }, ...Array(6).fill({ type: 'user/message' })])
  const priced = session.surface.nodes.map((seq, i) => ({ seq, tokens: 10 }))
  const range = selectCompactableRange(session, alwaysBalanced, { nodes: priced, retainTokens: 25 })
  assert.deepEqual(range, { start: 1, end: 3 })
}

console.log('14) budget: whole history fits the tail budget -> null...')
{
  const session = makeSession([{ type: 'system/message' }, ...Array(3).fill({ type: 'user/message' })])
  const priced = session.surface.nodes.map((seq, i) => ({ seq, tokens: 10 }))
  assert.equal(selectCompactableRange(session, alwaysBalanced, { nodes: priced, retainTokens: 100 }), null)
}

console.log('15) budget: stale pricing (seqs do not match the surface) -> final node only...')
{
  const session = makeSession([{ type: 'system/message' }, ...Array(6).fill({ type: 'user/message' })])
  const stale = [{ seq: 99, tokens: 10 }, { seq: 98, tokens: 10 }]
  const range = selectCompactableRange(session, alwaysBalanced, { nodes: stale, retainTokens: 25 })
  assert.deepEqual(range, { start: 1, end: 5 })
}


console.log('select-range: retained tail...')
{
  const session = makeSession([
    { type: 'system/message' }, { type: 'user/message' }, { type: 'user/message' },
    { type: 'user/message' }, { type: 'user/message' },
  ])
  const nodes = [0, 1, 2, 3, 4].map(seq => ({ seq, tokens: 100 }))
  assert.deepEqual(
    selectCompactableRange(session, alwaysBalanced, { nodes, retainTokens: 200 }),
    { start: 1, end: 2 },
    'keeps the newest 200 tokens (two nodes)',
  )
  assert.equal(
    selectCompactableRange(session, alwaysBalanced, { nodes, retainTokens: 10_000 }),
    null,
    'everything fits the tail: nothing to compact',
  )
  assert.deepEqual(
    selectCompactableRange(session, alwaysBalanced, { nodes: nodes.slice(1), retainTokens: 200 }),
    { start: 1, end: 3 },
    'mismatched pricing falls back to keep-last-node',
  )
}

