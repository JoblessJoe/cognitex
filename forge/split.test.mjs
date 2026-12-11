import test from 'node:test'
import assert from 'node:assert/strict'
import { split } from './split.mjs'
const mk = (ex, ...s) => s.map((x, i) => ({ task: 'polyglot', window: 1, seed: i + 1, exercise: ex, success: x }))
test('keeps only mixed exercises; dev/test disjoint and stable', () => {
  const rows = [...mk('always', 1, 1), ...mk('never', 0, 0), ...mk('half', 1, 0), ...mk('half2', 0, 1), ...mk('half3', 1, 0), ...mk('half4', 1, 0)]
  const a = split(rows), b = split(rows)
  assert.deepEqual(a, b)
  const all = [...a.dev, ...a.test]
  assert.deepEqual(all.sort(), ['half', 'half2', 'half3', 'half4'])
  assert.equal(new Set(all).size, all.length)
})
test('excluded rows are ignored', () => {
  assert.deepEqual(split([{ exercise: 'x', success: 1, invalid: true }, { exercise: 'x', success: 0 }]).dev.concat(split([{ exercise: 'x', success: 1, invalid: true }, { exercise: 'x', success: 0 }]).test), [])
})
