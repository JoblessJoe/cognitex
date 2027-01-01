import './helpers/test-home.js'
import { step } from './helpers/session-doubles.js'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// apply() wiring: the plugin's listeners leave ledger entries (mask/curate paths are covered by unit tests above).
{
  const { apply } = await import('../index.js')
  const { queueNotice } = await import('../src/state/operator-notices.js')
  const { ledgerPath } = await import('../src/infra/ledger.js')
  const handlers = {}
  const self = {
    on(event, fn) { (handlers[event] ??= []).push(fn) },
    get: () => undefined,
    inject: () => {},
    tools: { register() {} },
    logger: { info() {}, warn() {} },
    plugin(spec) { spec.apply(self); return { dispose() {} } },
  }
  const anchorDir = mkdtempSync(join(tmpdir(), 'cognitex-wire-'))
  apply(self, { anchor: { dir: anchorDir }, loopGuard: false, attribution: false })
  const chain = (list, args, fallback) => {
    const go = i => i >= list.length ? Promise.resolve(fallback) : list[i](...args, () => go(i + 1))
    return go(0)
  }
  const userMsg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'build the thing' }] }
  const events = [{ seq: 0, type: 'user/message', data: userMsg }]
  const session = { id: 'wire-sess', surface: { nodes: [0] }, eventAt: s => events[s], deriveEventMessage: e => e.data, header: {} }
  const agent = { session }
  const rows = () => readFileSync(ledgerPath('wire-sess'), 'utf8').trim().split('\n').map(l => JSON.parse(l))

  await chain(handlers['agent/pre-step'], [{ agent, messages: [userMsg], step: 1, signal: undefined }], { kind: 'enter', messages: [userMsg] })
  assert.ok(rows().some(r => r.kind === 'anchor' && r.reason === 'scaffold' && r.afterSha256), 'anchor scaffold ledgered')

  queueNotice(session, 'cognitex: something to see')
  for (const h of handlers['agent/status']) await h({ status: 'idle', agent }, async () => {})
  assert.ok(rows().some(r => r.kind === 'notice' && r.reason === 'undelivered-at-idle'), 'idle flushes pending notices to the ledger')
  assert.ok(rows().some(r => r.kind === 'safe-point' && r.reason === 'agent-idle'))

  const big = 'y'.repeat(20000)
  const out = await chain(handlers['tools/post-execute'], [{ agent, name: 'bash', callId: 'w1', arguments: {} }, { content: [{ type: 'text', text: big }] }], { kind: 'accept', content: [{ type: 'text', text: big }] })
  assert.ok(out.content.some(b => b.text.includes('something to see')), 'queued notice still reaches the model')
  const r = rows()
  assert.ok(r.some(e => e.kind === 'bash-cap' && e.callId === 'w1' && e.fullOutputPath), 'bash cap ledgered with output path')
  assert.ok(r.some(e => e.kind === 'notice' && e.reason === 'delivered' && e.callId === 'w1'), 'notice delivery ledgered with call id')

  // periodic anchor append is its own ledgered block with the call id
  await chain(handlers['agent/pre-step'], [{ agent, messages: [], step: 15, signal: undefined }], { kind: 'enter', messages: [] })
  const out2 = await chain(handlers['tools/post-execute'], [{ agent, name: 'read', callId: 'w2', arguments: {} }, { content: [{ type: 'text', text: 'small' }] }], { kind: 'accept', content: [{ type: 'text', text: 'small' }] })
  assert.ok(out2.content.length > 1, 'anchor periodic block appended')
  assert.ok(rows().some(e => e.kind === 'anchor' && e.reason === 'inject-periodic' && e.callId === 'w2' && e.text), 'periodic injection ledgered with call id + text')
  console.log('apply() wiring ledger ok')
}
