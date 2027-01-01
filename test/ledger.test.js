import './helpers/test-home.js'
import { COGNITEX_TEST_HOME } from './helpers/test-home.js'
import { step } from './helpers/session-doubles.js'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'

// ---- ledger (workstream A) ------------------------------------------------
{
  const { record, formatEntry, sha256, ledgerPath, setAppender, PLUGIN_VERSION } = await import('../src/infra/ledger.js')
  setAppender(null)
  const e = formatEntry('mask', { reason: 'stale', step: 7, tokensBefore: 100, tokensAfter: 10, before: 'abc', after: 'x' }, { sessionId: 's1' })
  assert.equal(e.type, 'cognitex/intervention')
  assert.equal(e.kind, 'mask'); assert.equal(e.step, 7); assert.equal(e.reason, 'stale')
  assert.equal(e.beforeSha256, sha256('abc')); assert.equal(e.afterSha256, sha256('x'))
  assert.equal(e.version, PLUGIN_VERSION); assert.ok(!('before' in e) && !('after' in e), 'raw text never stored in the entry')
  // JSONL fallback: file 0600, dir 0700, one line per call.
  assert.equal(record({ id: 'led-s1' }, 'nudge', { reason: 'threshold', callId: 'c1' }), true)
  assert.equal(record({ id: 'led-s1' }, 'nudge', { reason: 'threshold', callId: 'c2' }), true)
  const lines = readFileSync(ledgerPath('led-s1'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.deepEqual(lines.map(l => l.callId), ['c1', 'c2'])
  assert.equal(statSync(ledgerPath('led-s1')).mode & 0o777, 0o600)
  assert.equal(statSync(join(COGNITEX_TEST_HOME, 'ledger')).mode & 0o777, 0o700)
  // Custom-event backend is preferred when dsh offers it; a throwing appender falls back to JSONL.
  const seen = []
  setAppender((s, type, data) => { seen.push([type, data.kind]) })
  record({ id: 'led-s2', append() {} }, 'curate', {})
  assert.deepEqual(seen, [['plugin:cognitex/intervention', 'curate']])
  setAppender(() => { throw new Error('reentrant') })
  assert.equal(record({ id: 'led-s3', append() {} }, 'curate', { reason: 'x' }), true)
  assert.ok(existsSync(ledgerPath('led-s3')), 'append failure falls back to the JSONL file')
  setAppender(null)
  // Never throws: circular data, null session, hostile id.
  const circ = {}; circ.self = circ
  assert.doesNotThrow(() => record(null, 'error', { circ }))
  assert.doesNotThrow(() => record({ id: '../../etc/x' }, 'error', {}))
  assert.equal(dirname(ledgerPath('../../etc/x')), join(COGNITEX_TEST_HOME, 'ledger'), 'session id cannot escape the ledger dir')
  assert.ok(existsSync(ledgerPath(null)), 'session-less events go to the global ledger')
  console.log('ledger ok')
}
