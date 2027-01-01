import './helpers/test-home.js'
import assert from 'node:assert/strict'
import { summarizeContextUsage } from '../src/context/context-usage.js'
import { bigOutputsLine, contextStatusAction } from '../src/context/context-status-text.js'

console.log('8) context_status: no projection state (service not mounted) -> unavailable...')
assert.deepEqual(summarizeContextUsage(undefined), { available: false })

console.log('9) context_status: no request logged yet -> surfaceTokens only, no window...')
{
  const result = summarizeContextUsage({ surfaceTokens: 120 })
  assert.deepEqual(result, { available: true, usedTokens: 120, estimated: true })
}

console.log('10) context_status: window known, no usage sample yet -> surfaceTokens, estimated...')
{
  const result = summarizeContextUsage({ contextWindow: 10_000, surfaceTokens: 500 })
  assert.deepEqual(result, {
    available: true, contextWindow: 10_000, usedTokens: 500, percentUsed: 5, estimated: true,
  })
}

console.log('11) context_status: real usage sample -> pressure + surface delta, not estimated...')
{
  // 1000 prompt tokens sampled when surface was 800; surface has since grown to 950
  // (e.g. new tool output) -> projected usage = 1000 + (950 - 800) = 1150.
  const result = summarizeContextUsage({
    contextWindow: 10_000,
    pressureTokens: 1_000,
    sampledSurfaceTokens: 800,
    surfaceTokens: 950,
  })
  assert.deepEqual(result, {
    available: true, contextWindow: 10_000, usedTokens: 1_150, percentUsed: 11.5, estimated: false,
  })
}

console.log('12) context_status: surface shrank below the sample (e.g. compaction) -> clamped to 0...')
{
  const result = summarizeContextUsage({
    contextWindow: 10_000,
    pressureTokens: 200,
    sampledSurfaceTokens: 5_000,
    surfaceTokens: 100,
  })
  assert.equal(result.usedTokens, 0)
}

console.log('12b) context_status: ratio -> ONE concrete next action (incl. shared-pool)...')
{
  const v = (extra) => ({ available: true, contextWindow: 10_000, usedTokens: 5_000, percentUsed: 50, ...extra })
  // Past the safe point -> compact_now.
  assert.match(contextStatusAction(v({ safePointRatio: 0.4, percentUsed: 95 })), /compact_now/, 'past safe point -> compact_now')
  assert.match(contextStatusAction(v({ safePointRatio: 0.4, percentUsed: 95 })), /95% of window/, 'states the ratio')
  // Under the safe point -> room to finish the step.
  assert.match(contextStatusAction(v({ safePointRatio: 0.4, percentUsed: 30 })), /you have room/, 'under safe point -> room')
  assert.doesNotMatch(contextStatusAction(v({ safePointRatio: 0.4, percentUsed: 30 })), /compact_now/, 'no compact_now under the point')
  // No safe point (ratio disabled) but the shared pool is tight -> curate.
  assert.match(contextStatusAction(v({ poolTight: true, poolOthers: 3 })), /pool is tight/, 'tight pool -> curate')
  assert.match(contextStatusAction(v({ poolTight: true, poolOthers: 3 })), /curate/, 'points at curate')
  assert.match(contextStatusAction(v({ poolTight: true, poolOthers: 3 })), /2 other chats/, 'names the other chats')
  // No safe point, pool fine (or unknown) -> room.
  assert.match(contextStatusAction(v({ poolTight: false })), /you have room/, 'pool fine -> room')
  assert.match(contextStatusAction(v({})), /you have room/, 'nothing actionable -> still one line')
}

console.log('context_status: names the biggest visible outputs as curate ids...')
{
  const ev = (seq, text) => ({ seq, type: 'tool/result', toolCallId: `c${seq}`, message: { role: 'tool', toolCallId: `c${seq}`, content: [{ type: 'text', text }] } })
  const events = [ev(3, 'a'.repeat(9000)), ev(5, 'b'.repeat(3000)), ev(7, 'tiny')]
  const session = {
    surface: { nodes: events.map(e => e.seq) },
    eventAt: seq => events.find(e => e.seq === seq),
    deriveEventMessage: e => e.message,
  }
  const line = bigOutputsLine(session, { minChars: 2000, neverMask: [] })
  assert.match(line, /curate ids\): 3 .*~2,250 tok; 5 /, 'largest first, with ids')
  assert.doesNotMatch(line, /7 /, 'tiny result left out')
  assert.equal(bigOutputsLine(session, false), undefined, 'mask off -> no line')
}

