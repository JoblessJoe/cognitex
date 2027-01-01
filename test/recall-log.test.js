import './helpers/test-home.js'
import { makeLiveSession } from './helpers/session-doubles.js'
import assert from 'node:assert/strict'
import { pruneRecallLog, RECALL_LOG_MAX_ENTRIES } from '../src/state/recall-log.js'

console.log('curate: recall log is bounded and evicts oldest-first (LRU)...')
{
  const mk = (n) => {
    const log = new Map()
    for (let i = 1; i <= n; i += 1) log.set(i, { name: 'read', count: 0, masked: true })
    return log
  }
  // Under the cap: nothing evicted.
  assert.equal(pruneRecallLog(mk(5), 10), 0, 'under cap: no eviction')
  // Over the cap: evicts the oldest (front of the map) down to the cap.
  const log = mk(10)
  assert.equal(pruneRecallLog(log, 4), 6, 'evicts down to the cap')
  assert.equal(log.size, 4)
  assert.ok([...log.keys()].every(k => k >= 7), 'keeps the newest (5,6,7,8,9,10 -> 7,8,9,10)')
  assert.deepEqual([...log.keys()], [7, 8, 9, 10], 'oldest evicted first')
  // Default cap is the exported constant.
  const big = mk(RECALL_LOG_MAX_ENTRIES + 10)
  assert.equal(pruneRecallLog(big), 10, 'default cap evicts the excess')
  assert.equal(big.size, RECALL_LOG_MAX_ENTRIES)
  // LRU: re-inserting an id makes it the freshest, so it survives a prune that
  // would otherwise evict it.
  const lru = mk(4)
  lru.delete(1); lru.set(1, { name: 'read', count: 1, masked: true }) // "read back" id 1
  pruneRecallLog(lru, 2)
  assert.ok(lru.has(1), 'recently-read-back id survives eviction')
  assert.equal(lru.size, 2)
}


// B4: logCuratedMasks records hand-curated drops in the recall log.
{
  const { logCuratedMasks } = await import('../src/state/recall-log.js')
  const session = makeLiveSession([
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [
      { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"find /"}' },
    ] } } },
    { type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'big output' }] } } },
  ])
  const log = new Map()
  logCuratedMasks(log, session, [{ seq: 1, message: session.deriveEventMessage(session.eventAt(1)) }])
  assert.deepEqual(log.get(1), { name: 'bash', count: 0, masked: true }, 'curated drop logged like a masked one')
  // 2026-12-27 review: a session with an id binds its rows to that id, so a
  // recall from another session of the same bare seq cannot bump the count.
  const idSession = { ...session, id: 'sess-A' }
  const boundLog = new Map()
  logCuratedMasks(boundLog, idSession, [{ seq: 1, message: session.deriveEventMessage(session.eventAt(1)) }])
  assert.equal(boundLog.get(1).session, 'sess-A', 'row bound to the masking session')
  console.log('B4 logCuratedMasks ok')
}
