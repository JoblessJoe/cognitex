import './helpers/test-home.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Operator notices: warn()-class events also queue a labeled chat block so
// the operator sees them (2026-12-26 INVISIBLE-OUTPUTS fix).
{
  const { queueNotice, takeNotices } = await import('../src/state/operator-notices.js')
  const session = { id: 'test-notice-session' }
  assert.equal(takeNotices(session), undefined, 'nothing queued: no notice')
  queueNotice(session, 'cognitex: anchor write failed')
  queueNotice(session, 'cognitex: loop guard died')
  const block = takeNotices(session)
  assert.ok(block.startsWith('[cognitex notice —'), 'labeled notice block')
  assert.ok(block.includes('anchor write failed'), 'first notice in block')
  assert.ok(block.includes('loop guard died'), 'second notice in block')
  assert.ok(!block.includes('cognitex:'), 'cognitex: prefix stripped from messages')
  assert.equal(takeNotices(session), undefined, 'drained: no repeat')
  // Cap: a stuck warning loop must not flood chat.
  for (let i = 0; i < 10; i += 1) queueNotice(session, `cognitex: spam ${i}`)
  const capped = takeNotices(session)
  assert.ok(capped.split('|').length <= 5, 'capped at 5 notices per block')
  // Global notices (no session) ride the next result of any chat.
  queueNotice(null, 'cognitex: loop guard failed to start')
  const global = takeNotices({ id: 'any-session' })
  assert.ok(global?.includes('loop guard failed to start'), 'global notice delivered')
  console.log('operator notices ok')
}

{
  const { queueNotice, takeNotices } = await import('../src/state/operator-notices.js')
  const { ledgerPath } = await import('../src/infra/ledger.js')
  const sess = { id: 'notice-ledger' }
  for (let i = 0; i < 8; i += 1) queueNotice(sess, `cognitex: n${i}`)
  const text = takeNotices(sess)
  assert.ok(text.includes('+3 more notices dropped'), 'delivered block says how many were dropped')
  const rows = readFileSync(ledgerPath('notice-ledger'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(e => e.kind === 'notice')
  assert.equal(rows.filter(r => r.reason === 'queued').length, 5)
  assert.equal(rows.filter(r => r.reason === 'dropped-queue-full').length, 3, 'every dropped notice is ledgered with its text')
  console.log('notice ledger ok')
}
