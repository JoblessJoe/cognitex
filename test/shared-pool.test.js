import './helpers/test-home.js'
import assert from 'node:assert/strict'
import { poolPressure, sharedWindow, withWindow } from '../src/context/shared-pool.js'

{
  const q = { provider: 'llamacpp', model: 'q' }
  const chats = [
    { id: 'me', busy: true, ...q, usedTokens: 90000 },
    { id: 'sub', busy: true, ...q, usedTokens: 30000 },
    { id: 'idle', busy: false, ...q, usedTokens: 50000 },
    { id: 'other-model', busy: true, provider: 'llamacpp', model: 'r', usedTokens: 40000 },
  ]
  assert.deepEqual(sharedWindow(151552, 'me', chats, q), { contextWindow: 121552, pool: 151552, othersTokens: 30000, others: 1, fairShare: 75776 },
    'only OTHER running chats on the same model count')
  assert.equal(sharedWindow(151552, 'me', chats, q, 16384).contextWindow, 151552 - 46384, 'others charged their reply reserve too')
  // Fairness: a late, small subagent is never squeezed below an even share...
  const big = [{ id: 'main', busy: true, ...q, usedTokens: 140000 }, { id: 'sub', busy: true, ...q, usedTokens: 5000 }]
  assert.equal(sharedWindow(151552, 'sub', big, q, 16384).contextWindow, 75776, 'sub keeps its even share')
  // ...the big chat sees less room instead and has to compact.
  assert.equal(sharedWindow(151552, 'main', big, q, 16384).contextWindow, 151552 - 21384, 'main charged sub used + reserve')
  // Everyone big -> everyone converges on pool / n.
  const three = ['a', 'b', 'c'].map(id => ({ id, busy: true, ...q, usedTokens: 90000 }))
  assert.equal(sharedWindow(150000, 'a', three, q, 16384).contextWindow, 50000)
  assert.ok(sharedWindow(100, 'me', [{ id: 'x', busy: true, ...q, usedTokens: 5000 }], q).contextWindow >= 50, 'floor = even share')
  assert.deepEqual(withWindow({ available: true, usedTokens: 50, contextWindow: 200, percentUsed: 25 }, 100),
    { available: true, usedTokens: 50, contextWindow: 100, percentUsed: 50 })
  const u = { available: true, usedTokens: 50, contextWindow: 200, percentUsed: 25 }
  assert.equal(withWindow(u, undefined), u, 'no shared pool -> unchanged')
}
assert.deepEqual(poolPressure(151552, [{ usedTokens: 140000 }, { usedTokens: 5000 }], 16384), { tight: true, freeTokens: 6552 }, 'no room for 2 replies')
assert.deepEqual(poolPressure(151552, [{ usedTokens: 60000 }, { usedTokens: 5000 }], 16384), { tight: false, freeTokens: 86552 })
console.log('shared-pool: per-chat share of one KV pool...')


// B5: busyOnModel filters the display list down to what holds KV now.
{
  const { busyOnModel } = await import('../src/context/shared-pool.js')
  const target = { provider: 'llamacpp', model: 'q' }
  const chats = [
    { id: 'me', busy: false, provider: 'llamacpp', model: 'q', usedTokens: 10 },
    { id: 'other', busy: true, provider: 'llamacpp', model: 'q', usedTokens: 20 },
    { id: 'elsewhere', busy: true, provider: 'llamacpp', model: 'r', usedTokens: 30 },
  ]
  assert.deepEqual(busyOnModel(chats, target).map(c => c.id), ['other'],
    'idle self and other models excluded — tight math no longer counts idle self')
  console.log('B5 busyOnModel ok')
}

{
  const { expireBusy, CHAT_BUSY_TTL_MS } = await import('../src/context/shared-pool.js')
  const chats = new Map([['ghost', { busy: true, at: 0 }], ['live', { busy: true, at: 1_000_000 + CHAT_BUSY_TTL_MS - 1000 }], ['idle', { busy: false, at: 0 }]])
  const expired = []
  expireBusy(chats, 1_000_000 + CHAT_BUSY_TTL_MS, undefined, id => expired.push(id))
  assert.deepEqual(expired, ['ghost'])
  assert.equal(chats.get('ghost').busy, false)
  assert.equal(chats.get('live').busy, true, 'recent chat stays busy')
  console.log('E ghost busy ok')
}
