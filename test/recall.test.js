import './helpers/test-home.js'
import { makeLiveSession, toolResult, step } from './helpers/session-doubles.js'
import assert from 'node:assert/strict'
import { liveRecallIds, textChars } from '../src/masking/mask-markers.js'
import { maskResults } from '../src/masking/mask-results.js'
import { rehydrationHint } from '../src/compaction/rehydration.js'

console.log('13b) rehydration: liveRecallIds lists masked ids, capped oldest-first; hint text...')
{
  const mask = (session, seqs) => {
    const candidates = seqs.map(seq => {
      const e = session.eventAt(seq)
      return { seq, event: e, message: session.deriveEventMessage(e) }
    })
    return maskResults(session, candidates, {
      previewChars: 100,
      estimate: m => Math.ceil(textChars(m.content) / 4),
      freeze: m => m,
    })
  }

  // Two masked results -> both ids, oldest first.
  const two = makeLiveSession([
    { type: 'system/message' }, // 0
    toolResult('x'.repeat(5000)), // 1
    step, // 2
    toolResult('y'.repeat(3000)), // 3
    step, // 4
  ])
  mask(two, [1, 3])
  assert.deepEqual(liveRecallIds(two), ['1', '3'], 'masked ids, oldest first')

  // Twelve masked results -> capped at 10, oldest first.
  const specs = [{ type: 'system/message' }]
  for (let i = 0; i < 12; i += 1) {
    specs.push(toolResult('x'.repeat(5000)), step)
  }
  const twelve = makeLiveSession(specs)
  const resultSeqs = []
  twelve.surface.nodes.forEach(n => { if (twelve.eventAt(n).type === 'tool/result') resultSeqs.push(n) })
  mask(twelve, resultSeqs)
  const ids = liveRecallIds(twelve)
  assert.equal(ids.length, 10, 'capped at 10')
  assert.deepEqual(ids, ['1', '3', '5', '7', '9', '11', '13', '15', '17', '19'], 'oldest 10 kept')

  // Nothing masked -> empty, and the hint says so; ids present -> lists them.
  const none = makeLiveSession([{ type: 'system/message' }, toolResult('x'.repeat(5000)), step])
  assert.deepEqual(liveRecallIds(none), [], 'nothing masked yet')
  assert.match(rehydrationHint(['1', '3']), /Recall ids still available via recall_output/, 'hint names recall_output')
  assert.match(rehydrationHint(['1', '3']), /1, 3/, 'hint lists the ids')
  assert.match(rehydrationHint([]), /Nothing masked yet/, 'clean text when empty')
  assert.match(rehydrationHint(undefined), /Nothing masked yet/, 'clean text when undefined')
}


// B11: liveRecallIds ignores prose quotes of the recall phrase.
{
  const { liveRecallIds } = await import('../src/masking/mask-markers.js')
  const { MASK_TAG, RECALL_HINT } = await import('../src/masking/mask-markers.js')
  const quoting = makeLiveSession([
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [] } } },
    { type: 'tool/result', data: { message: { role: 'tool', content: [
      { type: 'text', text: `model output quoting: you could call recall_output with id "42" to get it back` },
    ] } } },
  ])
  assert.deepEqual(liveRecallIds(quoting), [], 'a prose quote inflates nothing')
  const real = makeLiveSession([toolResult('x'.repeat(5000)), step])
  real.append('compaction/prune', { shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [0], shadowedTokenCount: 100 })
  real.append('tool/result', { message: { role: 'tool', content: [{ type: 'text', text: `${MASK_TAG} to save context (5,000 chars). ${RECALL_HINT}0" to get the full original back.]` }], source: { kind: 'cognitex' } } },
    { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 }, sourceEventSeqs: [0] })
  assert.deepEqual(liveRecallIds(real), ['0'], 'a real masked marker still lists')
  console.log('B11 liveRecallIds prose-quote ok')
}

// B9: recall paging + room cap
{
  const { recallToolOutput: recall, MAX_RECALL_CHARS } = await import('../src/masking/recall.js')
  const body = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n') // ~ 790 chars
  const s = makeLiveSession([toolResult(body)])
  const a = recall(s, '0', { limit: 100 })
  assert.equal(a.truncated, true)
  assert.ok(a.text.startsWith(body.slice(0, 100)))
  assert.match(a.text, /offset=100/, 'says how to continue')
  const b = recall(s, '0', { offset: 100, limit: 100 })
  assert.ok(b.text.startsWith(body.slice(100, 200)))
  const last = recall(s, '0', { offset: 700 })
  assert.equal(last.truncated, false)
  assert.equal(last.text, body.slice(700))
  const room = recall(s, '0', { room: 50 })
  assert.equal(room.truncated, true, 'room caps the reply')
  assert.match(room.text, /window room/)
  const big = makeLiveSession([toolResult('q'.repeat(MAX_RECALL_CHARS + 10))])
  assert.equal(recall(big, '0').truncated, true, 'default cap still applies')
  console.log('D: recall paging ok')
}
