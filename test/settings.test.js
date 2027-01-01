import './helpers/test-home.js'
import assert from 'node:assert/strict'

console.log('14b) T6: parseAdaptiveConfig — strict on unrecognized types...')
{
  const { parseAdaptiveConfig } = await import('../src/config/config-parsers.js')
  const { ADAPTIVE_DEFAULT_MIN_SAMPLES } = await import('../src/masking/adaptive.js')
  assert.deepEqual(parseAdaptiveConfig(true), { enabled: true, minSamples: ADAPTIVE_DEFAULT_MIN_SAMPLES }, 'true -> on, default floor')
  assert.deepEqual(parseAdaptiveConfig(undefined), { enabled: true, minSamples: ADAPTIVE_DEFAULT_MIN_SAMPLES }, 'absent -> on, default floor')
  assert.deepEqual(parseAdaptiveConfig(false), { enabled: false, minSamples: ADAPTIVE_DEFAULT_MIN_SAMPLES }, 'false -> off')
  assert.deepEqual(parseAdaptiveConfig({ minSamples: 5 }), { enabled: true, minSamples: 5 }, 'object -> on, custom floor')
  // Unrecognized types (e.g. a YAML string "false") throw instead of silently
  // becoming { enabled: true }.
  for (const bad of ['false', 'true', 0, 1, [], null]) {
    assert.throws(() => parseAdaptiveConfig(bad), /adaptive must be true, false, or \{ minSamples \}/, `bad type ${JSON.stringify(bad)} throws`)
  }
  // A malformed minSamples still throws its specific error.
  assert.throws(() => parseAdaptiveConfig({ minSamples: 0 }), /minSamples must be a positive integer/, 'minSamples 0 throws')
}

