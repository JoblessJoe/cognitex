import './helpers/test-home.js'
import { step } from './helpers/session-doubles.js'
import assert from 'node:assert/strict'
import { snapshot } from '../src/config/config-schema.js'
import { nextNudge } from '../src/context/nudge.js'

{
  const o = { threshold: 0.8, within: 0.15, step: 0.05 }
  const st = { level: -1 }
  assert.equal(nextNudge(st, 60, o), undefined, 'below band: silent')
  assert.match(nextNudge(st, 66, o), /^\[cognitex: context 66%.*compact_now/, 'nudge is labeled [cognitex:]')
  assert.equal(nextNudge(st, 68, o), undefined, 'same band: silent')
  assert.match(nextNudge(st, 71, o), /71%/, 'next step: nudge')
  assert.match(nextNudge(st, 82, o), /past the 80%/, 'past threshold says so')
  assert.equal(nextNudge(st, 30, o), undefined, 'after compaction: silent')
  assert.match(nextNudge(st, 66, o), /66%/, 're-armed after compaction')
  const b = { level: -1 }
  assert.equal(nextNudge(b, 70, o, false), undefined, 'mid-task below threshold: silent')
  assert.match(nextNudge(b, 70, o, true), /70%/, 'job boundary below threshold: nudge')
  assert.match(nextNudge(b, 81, o, false), /81%/, 'past threshold nudges anywhere')
  assert.deepEqual(snapshot({ a: { get: () => 1 }, b: 2, c: { x: 1 } }), { a: 1, b: 2, c: { x: 1 } }, 'snapshot resolves volatile refs')
  console.log('nudge ok')
}
