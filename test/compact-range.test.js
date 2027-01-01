import './helpers/test-home.js'
import assert from 'node:assert/strict'
import { compactRange } from '../src/compaction/compact-range.js'

// compactRange: never writes to the session before compacting (PR #1).
// A message appended mid-tool-call breaks tool_calls -> tool pairing.
{
  const appended = []
  const agent = { session: { append: (...args) => { appended.push(args); return {} } } }
  const calls = []
  const compaction = {
    compactRegion: async (start, end, a, signal) => {
      calls.push({ start, end, a, signal })
      return { shadowedSeqs: [3, 4, 5], shadowedTokenCount: 1200 }
    },
  }
  const signal = new AbortController().signal
  const out = await compactRange(compaction, agent, { start: 3, end: 6 }, signal)
  assert.deepEqual(appended, [], 'nothing appended to the session')
  assert.deepEqual(calls, [{ start: 3, end: 6, a: agent, signal }])
  assert.deepEqual(out, { compacted: true, shadowedCount: 3, shadowedTokenCount: 1200 })
  console.log('ok compactRange appends nothing mid-tool-call')
}
