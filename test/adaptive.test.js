import './helpers/test-home.js'
import { COGNITEX_TEST_HOME } from './helpers/test-home.js'
import { makeLiveSession, step } from './helpers/session-doubles.js'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { staleToolResults } from '../src/masking/stale-results.js'

console.log('14) T6: adaptive masking — recall log steers the mask policy...')
{
  const { adaptiveMasking, ADAPTIVE_DEFAULT_MIN_SAMPLES } = await import('../src/masking/adaptive.js')

  // Pure policy: a never-recalled class (all 0) is biased toward masking; a
  // twice-recalled class (any >=2) is kept visible longer (age gate doubled);
  // below minSamples the class is untouched (pure fixed heuristic).
  const never = adaptiveMasking(
    [{ name: 'read', count: 0, masked: true }, { name: 'read', count: 0, masked: true }, { name: 'read', count: 0, masked: true }],
    { minSamples: ADAPTIVE_DEFAULT_MIN_SAMPLES },
  )
  assert.equal(never.weightBonus.read, 1, 'never-recalled class biased toward masking')
  assert.equal(never.afterStepsMultiplier.read, undefined, 'never-recalled class does not extend age')

  const often = adaptiveMasking(
    [{ name: 'bash', count: 2, masked: true }, { name: 'bash', count: 0, masked: true }, { name: 'bash', count: 3, masked: true }],
    { minSamples: ADAPTIVE_DEFAULT_MIN_SAMPLES },
  )
  assert.equal(often.afterStepsMultiplier.bash, 2, 'twice-recalled class kept visible longer')
  assert.equal(often.weightBonus.bash, undefined, 'twice-recalled class is not masked sooner')

  const sparse = adaptiveMasking(
    [{ name: 'read', count: 0, masked: true }, { name: 'read', count: 0, masked: true }],
    { minSamples: ADAPTIVE_DEFAULT_MIN_SAMPLES },
  )
  assert.deepEqual(sparse, { afterStepsMultiplier: {}, weightBonus: {} }, 'below minSamples -> pure heuristic')

  // Unmasked entries (ids that were never hidden) carry no signal.
  const unmasked = adaptiveMasking([{ name: 'read', count: 0, masked: false }], { minSamples: 1 })
  assert.deepEqual(unmasked, { afterStepsMultiplier: {}, weightBonus: {} }, 'unmasked ids contribute no samples')

  const toolCallMessage = calls => ({
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: calls.map(c => ({ type: 'tool-call', id: c.id, name: c.name, arguments: '{}' })) } },
  })
  const namedResult = (id, text) => ({
    type: 'tool/result',
    data: { message: { role: 'tool', toolCallId: id, content: [{ type: 'text', text }] } },
  })

  // Integration: a never-recalled class is masked before an equal-size
  // un-learned class (weight bonus lifts it above the fixed order).
  // Integration: a never-recalled class is masked before an equal-size
  // un-learned class. Both base weight 1; without the bonus the older one
  // (job_output) is first, with it the learned-safe bash overtakes it.
  const sOrder = makeLiveSession([
    { type: 'system/message' },
    toolCallMessage([{ id: 'j', name: 'job_output' }, { id: 'b', name: 'bash' }]),
    namedResult('j', 'j'.repeat(5000)), // 2: job_output (older, un-learned)
    namedResult('b', 'b'.repeat(5000)), // 3: bash (newer, never-recalled class)
    step, step, step, step,
  ])
  const plain = staleToolResults(sOrder, { afterSteps: 4, minChars: 2000, neverMask: [] })
  assert.deepEqual(plain.map(c => c.seq), [2, 3], 'no bonus: stable oldest-first')
  const boosted = staleToolResults(sOrder, { afterSteps: 4, minChars: 2000, neverMask: [], weightBonus: { bash: 1 } })
  assert.deepEqual(boosted.map(c => c.seq), [3, 2], 'never-recalled bash masked before un-learned job_output')
  assert.deepEqual(boosted.map(c => c.weight), [2, 1], 'bonus lifts the learned class above the rest')

  // A twice-recalled class is kept visible past the normal age gate: the same
  // read is a candidate at the base gate but not at the doubled one.
  const sAge = makeLiveSession([
    { type: 'system/message' },
    toolCallMessage([{ id: 'r', name: 'read' }]),
    namedResult('r', 'r'.repeat(5000)), // 2: read, 4 steps old
    step, step, step, step,
  ])
  const base = staleToolResults(sAge, { afterSteps: 4, minChars: 2000, neverMask: [] })
  assert.equal(base.length, 1, 'at the base gate the read is a candidate')
  const doubled = staleToolResults(sAge, { afterSteps: 4, minChars: 2000, neverMask: [], afterStepsByName: { read: 8 } })
  assert.equal(doubled.length, 0, 'at the doubled gate the read is kept visible')
}


// F2: recall-log snapshot round-trips; corrupt/wrong-shape files start fresh.
{
  const { loadRecallLogSnapshot, saveRecallLogSnapshot } = await import('../src/masking/adaptive.js')
  const dir = mkdtempSync(join(tmpdir(), 'cognitex-snap-'))
  const path = join(dir, 'recall-log.json')
  const entries = [
    { seq: 5, name: 'bash', count: 2, masked: true },
    { seq: 7, name: 'read', count: 0, masked: true, session: 'sess-A' },
  ]
  assert.equal(saveRecallLogSnapshot(entries, path), true, 'save ok')
  assert.deepEqual(loadRecallLogSnapshot(path), entries, 'round-trip')
  // 2026-12-27 review: the session binding survives the round-trip; a binding
  // of the wrong type is dropped (legacy rows stay unbound and keep counting).
  rmSync(path) // saves merge with the file now; start from a clean one
  assert.equal(saveRecallLogSnapshot([{ seq: 8, name: 'read', count: 0, masked: true, session: 42 }], path), true)
  assert.deepEqual(loadRecallLogSnapshot(path)[0].session, undefined, 'non-string session binding dropped')
  assert.deepEqual(readdirSync(dir).filter(f => f.includes('.tmp-')), [], 'no tmp left behind')
  // Entries without a name are skipped on save (policy needs the class).
  rmSync(path)
  assert.equal(saveRecallLogSnapshot([{ seq: 1, count: 0 }], path), true)
  assert.deepEqual(loadRecallLogSnapshot(path), [], 'nameless entries dropped')
  writeFileSync(path, '{not json')
  assert.deepEqual(loadRecallLogSnapshot(path), [], 'corrupt file -> fresh start')
  writeFileSync(path, JSON.stringify({ version: 2, entries }))
  assert.deepEqual(loadRecallLogSnapshot(path), [], 'wrong version -> fresh start')
  writeFileSync(path, JSON.stringify({ version: 1, entries: [{ seq: 'x' }, null, { seq: 9, name: 'bash', count: -3, masked: true }] }))
  assert.deepEqual(loadRecallLogSnapshot(path), [{ seq: 9, name: 'bash', count: 0, masked: true }], 'bad rows skipped, count clamped')
  console.log('F2 recall-log snapshot ok')
}

// maskingFromStats (used for the merge path) agrees with adaptiveMasking.
{
  const { adaptiveMasking, maskingFromStats, recallClassStats } = await import('../src/masking/adaptive.js')
  const entries = [
    { name: 'bash', count: 0, masked: true },
    { name: 'bash', count: 0, masked: true },
    { name: 'bash', count: 0, masked: true },
    { name: 'read', count: 3, masked: true },
    { name: 'read', count: 0, masked: true },
    { name: 'read', count: 0, masked: true },
  ]
  assert.deepEqual(maskingFromStats(recallClassStats(entries)), adaptiveMasking(entries), 'stats path == entries path')
  console.log('maskingFromStats equivalence ok')
}

// B10: young entries do not count toward `never`; stats keyed by model
{
  const { adaptiveMasking: am } = await import('../src/masking/adaptive.js')
  const young = [1, 2, 3].map(seq => ({ seq, name: 'read', count: 0, masked: true, step: 10 }))
  assert.deepEqual(am(young, { minSamples: 3, currentStep: 12 }).weightBonus, {}, 'young unrecalled entries are no signal')
  assert.deepEqual(am(young, { minSamples: 3, currentStep: 30 }).weightBonus, { read: 1 }, 'old unrecalled entries count')
  const legacy = [1, 2, 3].map(seq => ({ seq, name: 'read', count: 0, masked: true }))
  assert.deepEqual(am(legacy, { minSamples: 3, currentStep: 12 }).weightBonus, { read: 1 }, 'step-less (legacy) entries count as old')
  const mixed = [...young.map(e => ({ ...e, step: 0, model: 'a/m1' })), { seq: 9, name: 'read', count: 3, masked: true, step: 0, model: 'a/m2' }]
  assert.deepEqual(am(mixed, { minSamples: 3, currentStep: 50, model: 'a/m1' }).weightBonus, { read: 1 }, 'other model entries ignored')
  const { saveRecallLogSnapshot, loadRecallLogSnapshot } = await import('../src/masking/adaptive.js')
  const p = join(COGNITEX_TEST_HOME, 'rl.json')
  saveRecallLogSnapshot([{ seq: 1, name: 'read', count: 0, masked: true, step: 4, model: 'a/m1' }], p)
  assert.deepEqual(loadRecallLogSnapshot(p), [{ seq: 1, name: 'read', count: 0, masked: true, step: 4, model: 'a/m1' }])
  console.log('D: adaptive bias ok')
}
