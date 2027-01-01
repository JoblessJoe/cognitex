import './helpers/test-home.js'
import assert from 'node:assert/strict'

// F4: effectiveConfig fills defaults and honors false/overrides.
{
  const { effectiveConfig } = await import('../src/config/effective-config.js')
  const d = effectiveConfig({})
  assert.equal(d.safe, 0.65, 'safe default matches the host')
  assert.equal(d.hard, 0.85)
  assert.equal(d.after, 4)
  assert.equal(d.minChars, 2000)
  assert.equal(d.bash, 8000)
  assert.equal(d.reply, 16384)
  const o = effectiveConfig({ safePointRatio: 0.7, mask: { afterSteps: 6 }, hardRatio: false, nudge: { within: 0.2 } })
  assert.equal(o.safe, 0.7)
  assert.equal(o.after, 6)
  assert.equal(o.hard, false, 'false stays false')
  assert.equal(o.within, 0.2)
  assert.equal(o.minChars, 2000, 'unset mask keys fall back')
  const off = effectiveConfig({ mask: false })
  assert.equal(off.mask, false)
  assert.equal(off.after, false)
  // Review fix: a globally-disabled nudge must report false, not true.
  assert.equal(effectiveConfig({}).nudge, true, 'nudge on by default')
  assert.equal(effectiveConfig({ nudge: false }).nudge, false, 'nudge: false reported')
  assert.equal(effectiveConfig({ nudge: { enabled: false } }).nudge, false, 'nudge.enabled: false reported')
  console.log('F4 effectiveConfig ok')
}
