import test from 'node:test'
import assert from 'node:assert/strict'
import { rowScore, summarize, bestOfK, matchedK } from './score.mjs'

const r = (o) => ({ task: 't', window: 1, seed: 1, success: 1, outputTokens: 0, uncachedInput: 0, ...o })

test('rowScore: success + 0.5*perfect - 0.005*Mtokens', () => {
  assert.equal(rowScore(r({ success: 1, perfect: 1 })), 1.5)
  assert.equal(rowScore(r({ success: 0 })), 0)
  assert.ok(Math.abs(rowScore(r({ success: 1, outputTokens: 1e6, uncachedInput: 1e6 })) - 0.99) < 1e-9)
})
test('rowScore: excluded runs give null', () => {
  assert.equal(rowScore(r({ invalid: true })), null)
  assert.equal(rowScore(r({ timedOut: true })), null)
  assert.equal(rowScore(r({ sys: { contaminated: true } })), null)
})
test('rowScore: boolean success and missing fields', () => {
  assert.equal(rowScore({ success: true }), 1)
  assert.equal(rowScore({}), 0)
})
test('summarize', () => {
  const s = summarize([r({ success: 1, outputTokens: 100 }), r({ success: 0, outputTokens: 300 }), r({ invalid: true })])
  assert.equal(s.n, 3); assert.equal(s.valid, 2)
  assert.equal(s.successRate, 0.5)
  assert.equal(s.tokensMean, 200)
  assert.ok(Math.abs(s.scoreMean - (0.5 - 0.005 * 0.0002)) < 1e-9)
})
test('summarize: empty', () => {
  const s = summarize([]); assert.equal(s.valid, 0); assert.equal(s.successRate, 0)
})
test('bestOfK: any of first k seeds per task|window group', () => {
  const rows = [
    r({ task: 'a', seed: 1, success: 0 }), r({ task: 'a', seed: 2, success: 1 }), r({ task: 'a', seed: 3, success: 0 }),
    r({ task: 'b', seed: 1, success: 0 }), r({ task: 'b', seed: 2, success: 0 }), r({ task: 'b', seed: 3, success: 1 }),
  ]
  assert.equal(bestOfK(rows, 1), 0)
  assert.equal(bestOfK(rows, 2), 0.5)
  assert.equal(bestOfK(rows, 3), 1)
})
test('bestOfK: ignores excluded rows, uses seed order not row order', () => {
  const rows = [r({ seed: 2, success: 1 }), r({ seed: 1, success: 0 }), r({ seed: 3, success: 1, invalid: true })]
  assert.equal(bestOfK(rows, 1), 0)
  assert.equal(bestOfK(rows, 2), 1)
})
test('matchedK', () => {
  assert.equal(matchedK(100, 100), 1)
  assert.equal(matchedK(250, 100), 3)
  assert.equal(matchedK(50, 100), 1)
  assert.equal(matchedK(100, 0), 1)
})
test('bestOfK: groups by exercise when rows carry one', () => {
  const rows = [r({ exercise: 'x', seed: 1, success: 0 }), r({ exercise: 'x', seed: 35, success: 1 }), r({ exercise: 'y', seed: 2, success: 0 }), r({ exercise: 'y', seed: 36, success: 0 })]
  assert.equal(bestOfK(rows, 1), 0)
  assert.equal(bestOfK(rows, 2), 0.5)
})
