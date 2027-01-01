import './helpers/test-home.js'
import { readPluginSource } from './helpers/plugin-source.js'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { absorbUsageDrop } from '../src/anchor/anchor-state.js'

// live-test fixes: recall schema declares total/offset; bash description ignored by loop guard
{
  const { createLoopGuard } = await import('../src/loop-guard/loop-guard.js')
  const g = createLoopGuard()
  const r = [1, 2, 3].map(i => g.observe('bash', { command: 'cat status.txt', description: `poll ${i}` }).action)
  assert.deepEqual(r, ['allow', 'warn', 'deny'], 'bash description must not defeat loop detection')
  const src = readPluginSource()
  assert.ok(/truncated: \{ type: 'boolean' \},\s+total: \{ type: 'integer' \},\s+offset: \{ type: 'integer' \}/.test(src), 'recall_output schema declares total and offset')
  console.log('live-test fixes ok')
}

// live-test fixes 2: failed compaction backs off; mask-caused usage drop is absorbed
{
  const { createCompactionGate } = await import('../src/compaction/safe-point.js')
  const g = createCompactionGate()
  for (let k = 0; k < 8; k++) g.tick('s')
  assert.equal(g.check('s', 70).skip, false, 'no history: allowed')
  g.failed('s')
  assert.equal(g.check('s', 70).skip, true, 'failed compaction starts a cooldown')
  assert.equal(g.check('s', 70).reason, 'cooldown')
  for (let k = 0; k < 6; k++) g.tick('s')
  assert.equal(g.check('s', 70).reason, 'low-gain', 'after cooldown a zero-gain failure still backs off')
  assert.equal(g.check('s', 96).skip, false, 'absolute backstop always compacts')
  const idx = await import('../index.js')
  assert.equal(typeof absorbUsageDrop, 'function')
  absorbUsageDrop({}, 40) // unknown agent: no throw
  console.log('live-test fixes 2 ok')
}

// live-test fixes 3: no usage-drop heuristic for compaction; output dir reaper uses rmdirSync
{
  const src = readPluginSource()
  assert.ok(!/st\.lastPercent - percent > 15/.test(src), 'usage drop alone must not count as a compaction')
  assert.ok(!/rmSync\(dir, \{ recursive: false \}\)/.test(src), 'empty dir removal uses rmdirSync')
  console.log('live-test fixes 3 ok')
}
