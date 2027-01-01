import './helpers/test-home.js'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { noteCompaction, compactionCountOf, loadCompactionCounts } from '../src/state/compaction-counts.js'
import { renderContextStatus } from '../src/context/context-status-text.js'

console.log('12c) compaction count: per-session counter + render...')
{
  const dir = mkdtempSync(join(tmpdir(), 'cognitex-counts-'))
  const path = join(dir, 'compactions.json')
  try {
    assert.equal(compactionCountOf('no-such-session'), 0, 'unknown session -> 0')
    assert.equal(noteCompaction('count-test', { path }), 1)
    assert.equal(noteCompaction('count-test', { path }), 2)
    assert.equal(compactionCountOf('count-test'), 2)
    assert.equal(noteCompaction('count-other', { path }), 1, 'per session, no leakage')
    // Durability: the snapshot round-trips through loadCompactionCounts,
    // exactly like a dsh restart would.
    const reloaded = loadCompactionCounts(path)
    assert.equal(reloaded.get('count-test'), 2)
    assert.equal(reloaded.get('count-other'), 1)
    // Corrupt or wrong-shape files start fresh instead of throwing.
    writeFileSync(path, 'not json', 'utf8')
    assert.equal(loadCompactionCounts(path).size, 0)
    writeFileSync(path, JSON.stringify({ version: 2, counts: { a: 1 } }), 'utf8')
    assert.equal(loadCompactionCounts(path).size, 0, 'wrong version -> fresh')
    // Oversized snapshots are capped at load, same as the live registry.
    const huge = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`s${i}`, 1]))
    writeFileSync(path, JSON.stringify({ version: 1, counts: huge }), 'utf8')
    assert.equal(loadCompactionCounts(path).size, 512, 'load enforces the session cap')
    const base = { available: true, contextWindow: 10_000, usedTokens: 5_000, percentUsed: 50 }
    assert.match(renderContextStatus({ ...base, compactions: 0 }), /^(?!.*compaction)/, 'zero -> no mention')
    assert.match(renderContextStatus({ ...base, compactions: 1 }), /1 compaction so far this session/, 'singular')
    assert.match(renderContextStatus({ ...base, compactions: 3 }), /3 compactions so far this session/, 'plural')
    assert.match(renderContextStatus({ ...base, compactions: 2, bigOutputs: 'curate ids): 9 ~1,000 tok' }),
      /2 compactions so far this session\. curate ids\): 9/, 'combines with bigOutputs line')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}


{
  const dir = mkdtempSync(join(tmpdir(), 'cognitex-lru-'))
  const path = join(dir, 'compactions.json')
  // LRU: the touched-most-recently id survives eviction past the cap (512).
  noteCompaction('lru-hot', { path })
  for (let i = 0; i < 520; i++) { noteCompaction(`lru-fill-${i}`, { path }); noteCompaction('lru-hot', { path }) }
  assert.ok(compactionCountOf('lru-hot') >= 521, 'hot id kept through eviction')
  assert.equal(compactionCountOf('lru-fill-0'), 0, 'cold id evicted')
  // two writers: another process's other-session count survives our save; larger count wins.
  const p2 = join(dir, 'two.json')
  writeFileSync(p2, JSON.stringify({ version: 1, counts: { 'other-proc': 7, 'shared-id': 9 } }))
  const { saveCompactionCounts } = await import('../src/state/compaction-counts.js')
  assert.equal(saveCompactionCounts(new Map([['mine', 2], ['shared-id', 3]]), p2), true)
  const merged = loadCompactionCounts(p2)
  assert.equal(merged.get('other-proc'), 7, "other writer's session kept")
  assert.equal(merged.get('mine'), 2)
  assert.equal(merged.get('shared-id'), 9, 'max wins')
  assert.deepEqual(readdirSync(dir).filter(f => f.includes('.tmp-')), [])
  // recall log: other writer's rows kept, counts max'd
  const { saveRecallLogSnapshot, loadRecallLogSnapshot } = await import('../src/masking/adaptive.js')
  const p3 = join(dir, 'recall.json')
  saveRecallLogSnapshot([{ seq: 1, name: 'bash', count: 4, masked: true }, { seq: 2, name: 'read', count: 0, masked: true }], p3)
  saveRecallLogSnapshot([{ seq: 1, name: 'bash', count: 1, masked: true }, { seq: 3, name: 'read', count: 0, masked: true }], p3)
  const rows = loadRecallLogSnapshot(p3)
  assert.deepEqual(rows.map(r => r.seq).sort(), [1, 2, 3])
  assert.equal(rows.find(r => r.seq === 1).count, 4)
  console.log('E LRU + merge ok')
}
