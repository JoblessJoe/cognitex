import './helpers/test-home.js'
import assert from 'node:assert/strict'

// canary: the deprecated agent/request hook dying silently (dsh does not error
// on listeners for removed events) must produce ONE warning, not silence.
{
  const { createCapCanary } = await import('../src/reply-cap/cap-canary.js')
  let warnings = 0
  const canary = createCapCanary({ threshold: 3, warn: () => { warnings += 1 } })
  canary.noteStep(); canary.noteStep()
  assert.equal(canary.check(), false, 'below threshold: silent')
  canary.noteStep()
  assert.equal(canary.check(), true, 'threshold reached with zero fires: warns')
  assert.equal(warnings, 1)
  assert.equal(canary.check(), false, 'warns only once')
  const healthy = createCapCanary({ threshold: 3, warn: () => { warnings += 1 } })
  for (let i = 0; i < 10; i += 1) { healthy.noteStep(); healthy.noteFire() }
  assert.equal(healthy.check(), false, 'hook firing: never warns')
  assert.equal(warnings, 1, 'no extra warning')
  console.log('cap canary ok')
}
