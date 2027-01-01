import './helpers/test-home.js'
import { makeLiveSession, toolResult, step } from './helpers/session-doubles.js'
import assert from 'node:assert/strict'
import { curateCandidates, gateCurate } from '../src/masking/curate-candidates.js'
import { isMasked, MASK_TAG, textChars } from '../src/masking/mask-markers.js'
import { maskResults } from '../src/masking/mask-results.js'
import { recallToolOutput } from '../src/masking/recall.js'
import { splitCurateIds, CURATE_MAX_IDS } from '../src/masking/curate-ids.js'

console.log('curate: resolves ids, size-gates, batch-gates, masks via recall machinery...')
{
  const big = 'x'.repeat(5000) // 5000 chars
  const med = 'y'.repeat(3000) // 3000 chars
  const small = 'z'.repeat(500) // 500 chars (below minChars 2000)
  const session = makeLiveSession([
    { type: 'system/message' }, // seq 0
    toolResult(big), // seq 1
    step, // seq 2
    toolResult(med), // seq 3
    step, // seq 4
    toolResult(small), // seq 5
    step, // seq 6
  ])

  // Resolution: valid ids found; unknown / non-id / below-minChars skipped, no crash.
  const { found, skipped } = curateCandidates(session, ['1', '3', '5', '99', 'abc'], { minChars: 2000 })
  assert.deepEqual(found.map(c => c.seq), [1, 3], 'big + medium resolved')
  assert.deepEqual(
    skipped.map(s => s.reason),
    ['below minChars', 'no tool result at seq 99', 'not a recall id'],
    'small + unknown + non-id each skipped with a reason',
  )

  // The gate compares TOKENS to tokens (batch = batchRatio × window, tokens),
  // so candidates are sized in tokens with the same estimate index.js uses.
  // big 5000 chars -> 1250 tokens; med 3000 chars -> 750 tokens; total 2000.
  const sized = found.map(c => ({ ...c, tokens: Math.ceil(c.chars / 4) }))
  assert.deepEqual(gateCurate(sized, { batch: 1500 }).toDrop.map(c => c.seq), [1, 3], 'total over gate: all drop')
  assert.deepEqual(gateCurate(sized, { batch: 2001 }), { toDrop: [], gated: [1, 3] }, 'all under gate: no-op')
  // Per-message gate: a single big result clears the gate on its own; a
  // single small one never does.
  assert.deepEqual(gateCurate([{ seq: 1, tokens: 1250 }], { batch: 1000 }).toDrop.map(c => c.seq), [1], 'one big result drops')
  assert.deepEqual(gateCurate([{ seq: 5, tokens: 125 }], { batch: 2000 }), { toDrop: [], gated: [5] }, 'one small result gated')
  // Window-based (the review's acceptance test): with a real window the batch
  // is 10% of it in tokens. A batch below that is gated; at/above it passes.
  {
    const window = 151_552
    const batch = window * 0.1 // 15155.2 tokens
    const under = [{ seq: 1, tokens: 9_000 }, { seq: 3, tokens: 6_000 }] // 15_000 < 15_155
    assert.deepEqual(gateCurate(under, { batch }), { toDrop: [], gated: [1, 3] }, 'a batch below 10% of the window is gated')
    const at = [{ seq: 1, tokens: 9_000 }, { seq: 3, tokens: 6_200 }] // 15_200 >= 15_155
    assert.deepEqual(gateCurate(at, { batch }).toDrop.map(c => c.seq), [1, 3], 'a batch at/above 10% of the window passes')
    const solo = [{ seq: 1, tokens: 15_156 }] // single message >= batch
    assert.deepEqual(gateCurate(solo, { batch }).toDrop.map(c => c.seq), [1], 'a single message >= 10% of the window passes on its own')
  }

  // Happy path: gate passes, maskResults hides both, recall still restores.
  const { toDrop } = gateCurate(sized, { batch: 1500 })
  const result = maskResults(session, toDrop, {
    previewChars: 100,
    estimate: m => Math.ceil(textChars(m.content) / 4),
    freeze: m => m,
  })
  assert.equal(result.masked, 2)
  assert.ok(result.tokensSaved > 1500)
  // Surface now points at replacements citing the original seqs.
  const masked1 = session.eventAt(session.surface.nodes[1]).data.message.content[0].text
  assert.ok(masked1.includes(MASK_TAG) && masked1.includes('id "1"'))
  const masked3 = session.eventAt(session.surface.nodes[3]).data.message.content[0].text
  assert.ok(masked3.includes(MASK_TAG) && masked3.includes('id "3"'))
  // Recall restores the original, and a curate of an already-hidden id is skipped.
  assert.equal(recallToolOutput(session, '1').text, big)
  assert.equal(recallToolOutput(session, '3').text, med)
  const again = curateCandidates(session, ['1'], { minChars: 2000 })
  assert.equal(again.found.length, 0)
  assert.equal(again.skipped[0].reason, 'already hidden')

  // Result schema shape (what the tool returns).
  const schemaResult = { dropped: result.masked, skipped, tokensSaved: result.tokensSaved, recallIds: toDrop.map(c => String(c.seq)) }
  assert.equal(typeof schemaResult.dropped, 'number')
  assert.equal(typeof schemaResult.tokensSaved, 'number')
  assert.deepEqual(schemaResult.recallIds, ['1', '3'])
  assert.ok(schemaResult.skipped.every(s => typeof s.id === 'string' && typeof s.reason === 'string'))
}

console.log('curate: a stale-round id (masked, then compacted away) resolves, not "unknown"...')
{
  const est = m => Math.ceil(textChars(m.content) / 4)
  // A big result (seq 1) is masked -> replacement R1 (seq 3). The model holds
  // the id "1" from R1's marker. Then a compaction removes R1 from the surface
  // (compactRegion replaces the span with a checkpoint user message), so the
  // id is no longer live on the surface — but its original is still in the
  // append-only log and recall_output can restore it.
  const session = makeLiveSession([
    { type: 'system/message' }, // 0
    toolResult('x'.repeat(5000)), // 1
  ])
  maskResults(session, [{ seq: 1, event: session.eventAt(1), message: session.deriveEventMessage(session.eventAt(1)) }],
    { previewChars: 100, estimate: est, freeze: m => m })
  const R1 = session.surface.nodes[1]
  assert.ok(isMasked(session.deriveEventMessage(session.eventAt(R1)).content, session.eventAt(R1), session), 'R1 is the masked replacement')
  // Simulate compactRegion over the span: replace [1..R1] with a checkpoint
  // user message (the surface node that now stands in for the range).
  const checkpointSeq = session.events.length
  session.append('user/message', { message: { role: 'user', content: [{ type: 'text', text: 'summary' }] } },
    { surfaceOp: { op: 'replace', startSeq: R1, endSeq: R1 }, sourceEventSeqs: [R1] })
  assert.ok(!session.surface.nodes.includes(R1), 'compaction dropped R1 from the surface')
  assert.equal(session.surface.nodes.includes(checkpointSeq), true)

  // The id "1" is a VALID recall id (its original is in the log) but no longer
  // on the surface: curate must NOT report it as unknown — it skips with the
  // compacted reason, and recall_output still restores it.
  const stale = curateCandidates(session, ['1'], { minChars: 2000 })
  assert.equal(stale.found.length, 0, 'nothing left on the surface to drop')
  assert.equal(stale.skipped.length, 1)
  assert.match(stale.skipped[0].reason, /not on the surface anymore \(compacted\)/, 'compacted, not unknown')
  assert.doesNotMatch(stale.skipped[0].reason, /no tool result at seq/, 'not reported as unknown')
  assert.equal(recallToolOutput(session, '1').found, true, 'recall_output still restores it')

  // A truly-gone id (no tool result at that seq anywhere in the log) is still
  // reported as unknown.
  const gone = curateCandidates(session, ['999'], { minChars: 2000 })
  assert.equal(gone.found.length, 0)
  assert.match(gone.skipped[0].reason, /no tool result at seq 999/, 'truly-gone id reported unknown')

  // resolveRecallId: transitive — true for a masked id whose replacement is on
  // the surface (the common case), false for a seq that is not a tool result.
  const { resolveRecallId } = await import('../src/masking/recall-ids.js')
  const onSurface = makeLiveSession([
    { type: 'system/message' }, // 0
    toolResult('x'.repeat(5000)), // 1
  ])
  maskResults(onSurface, [{ seq: 1, event: onSurface.eventAt(1), message: onSurface.deriveEventMessage(onSurface.eventAt(1)) }],
    { previewChars: 100, estimate: est, freeze: m => m })
  assert.equal(resolveRecallId(onSurface, 1), true, 'masked id resolves (original in log)')
  assert.equal(resolveRecallId(onSurface, 999), false, 'non-tool-result seq does not resolve')
}


console.log('curate: per-call id cap splits overflow out...')
{
  const ids = Array.from({ length: CURATE_MAX_IDS + 5 }, (_, i) => String(i + 1))
  const { ids: kept, overflow } = splitCurateIds(ids)
  assert.equal(kept.length, CURATE_MAX_IDS, 'first CURATE_MAX_IDS kept')
  assert.deepEqual(kept, ids.slice(0, CURATE_MAX_IDS))
  assert.equal(overflow.length, 5, '5 overflow')
  assert.deepEqual(overflow, ids.slice(CURATE_MAX_IDS))
  // At the limit: nothing overflows.
  assert.deepEqual(splitCurateIds(ids.slice(0, CURATE_MAX_IDS)), { ids: ids.slice(0, CURATE_MAX_IDS), overflow: [] })
  // Fewer than the limit, empty, and non-array all pass through untouched.
  assert.deepEqual(splitCurateIds(['1', '2']), { ids: ['1', '2'], overflow: [] })
  assert.deepEqual(splitCurateIds([]), { ids: [], overflow: [] })
  assert.deepEqual(splitCurateIds(undefined), { ids: [], overflow: [] })
}

