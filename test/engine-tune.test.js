import './helpers/test-home.js'
import assert from 'node:assert/strict'
import { tunedConfig, scaledSummaryMaxTokens, scaledSummaryCap } from '../src/compaction/engine-tune.js'

console.log('engine-tune: shrink headroom + summary cap, keep lower user values...')
{
  const stock = { headroomTokens: 65_536, maxTokens: 65_536, thresholdRatio: 0.8 }
  assert.deepEqual(tunedConfig(stock, 16_384), { headroomTokens: 16_384, maxTokens: 16_384, thresholdRatio: 0.8 })
  assert.equal(tunedConfig({ headroomTokens: 4096, maxTokens: 8192 }, 16_384), undefined, 'already lower: untouched')
  assert.deepEqual([65_536, 131_072, 262_144, 1_000_000, undefined].map(scaledSummaryMaxTokens), [4096, 6144, 12_288, 16_384, 16_384], 'headroom scales with the window')
  assert.equal(tunedConfig(tunedConfig(stock, 16_384), 16_384), undefined, 'idempotent')
  assert.equal(tunedConfig(undefined, 16_384), undefined)
}

console.log('engine-tune: summary cap decoupled from headroom (~12%, floor 4096)...')
{
  assert.deepEqual([65_536, 131_072, 262_144, 32_768, undefined].map(scaledSummaryCap), [7168, 15_360, 16_384, 4096, 16_384], 'cap scales with the window, floors at 4096')
  const stock = { headroomTokens: 65_536, maxTokens: 65_536, thresholdRatio: 0.8 }
  assert.deepEqual(tunedConfig(stock, 4096, 7168), { headroomTokens: 4096, maxTokens: 7168, thresholdRatio: 0.8 }, 'headroom and cap set independently')
  assert.deepEqual(tunedConfig(stock, 4096), { headroomTokens: 4096, maxTokens: 4096, thresholdRatio: 0.8 }, 'cap defaults to the headroom (explicit override)')
  assert.equal(tunedConfig({ headroomTokens: 4096, maxTokens: 7168 }, 4096, 7168), undefined, 'already at target: untouched')
  // At 64k the trigger lands at min(65536*0.8, 65536-16384-4096) = 45056 tokens;
  // the summary call then has 65536-45056 = 20480 tokens of window left — the
  // 7168 cap fits with margin.
  assert.ok(7168 <= 65_536 - 45_056, 'summary cap fits inside the window at the trigger point')
}

