// Regression test against dsh's REAL Session + format validator (test.js uses a fake session,
// which hid two bugs: 2026-12-22 mask source + compact-checkpoint replace).
// Run: node --import $DSH_SRC/node_modules/tsx/esm test-real-session.mjs   (DSH_SRC default $DSH_SRC)
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { maskResults } from './src/masking/mask.js'
import { labelSurfaceInjections } from './src/context/attribution.js'
import { mkdtempSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
process.env.COGNITEX_HOME = mkdtempSync(join(tmpdir(), 'cognitex-real-'))
const ledger = await import('./src/infra/ledger.js')

const SRC = process.env.DSH_SRC ?? process.env.DSH_SRC
const imp = p => import(pathToFileURL(`${SRC}/packages/${p}/src/index.ts`).href)
const { Context } = await import(pathToFileURL(`${SRC}/node_modules/@deepseek-ai/cordis/lib/index.js`).href).catch(() => import('@deepseek-ai/cordis'))
const llm = await imp('llm/llm')
const sess = await imp('core/session')
const fmt = await imp('session/session-format-v3-to-v4')
const SessionStore = sess.default

const ctx = new Context()
await ctx.plugin(SessionStore)
const session = ctx.sessions.create(sess.SessionId('real-test'), { meta: { cwd: '/workspace', delegationDepth: 0, agentPreset: 'standard' } })

const user = (text, kind = 'user') => llm.createUserMessage({ content: [{ type: 'text', text }], source: { kind } })
session.append('turn/start', { turn: 1 })
// The ledger's session-log backend: dsh's own appendPluginRecord, used between a tool call and its result.
const { appendPluginRecord } = await imp('core/session')
ledger.setAppender(appendPluginRecord)
session.append('user/message', user('do the task'), { surfaceOp: 'append' })
session.append('user/message', user('This is an automatically generated checkpoint', 'compact-checkpoint'), { surfaceOp: 'append' })
session.append('step/start', { turn: 1, step: 1 })
session.append('assistant/message', { turn: 1, step: 1, message: llm.createAssistantMessage({ content: [{ type: 'tool-call', id: 'call_1', name: 'bash', arguments: '{}' }], source: { kind: 'model' } }) }, { surfaceOp: 'append' })
session.append('tool/call', { turn: 1, step: 1, callId: 'call_1', name: 'bash', arguments: '{}' })
assert.equal(ledger.record(session, 'nudge', { reason: 'real-session', callId: 'call_1', text: 'hi' }), true)
assert.ok(session.snapshotEvents().some(e => e.type === 'plugin:cognitex/intervention' && e.ignorable === true && e.data.callId === 'call_1'), 'ledger entry is a durable ignorable plugin record in the real log')
assert.ok(!existsSync(ledger.ledgerPath('real-test')), 'real backend used: no JSONL fallback file')
session.append('tool/result', { turn: 1, step: 1, message: llm.createToolResultMessage({ callId: 'call_1', content: [{ type: 'text', text: 'x'.repeat(5000) }], isError: false }) }, { surfaceOp: 'append', sourceEventSeqs: [session.snapshotEvents().length - 1] })
session.append('step/end', { turn: 1, step: 1 })
session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

session.append('turn/start', { turn: 2 })
// 1. masking a real tool result must not throw and must leave the log valid.
const toolSeq = session.snapshotEvents().findIndex(e => e.type === 'tool/result')
const event = session.eventAt(toolSeq)
const r = maskResults(session, [{ seq: toolSeq, event, message: session.deriveEventMessage(event) }], {
  previewChars: 100, estimate: m => Math.ceil(JSON.stringify(m.content).length / 4), freeze: llm.freezeMessage,
})
assert.equal(r.masked, 1, 'masked one result on a real session')

// 2. attribution must leave the compact-checkpoint node alone.
labelSurfaceInjections(session, llm.createUserMessage)
// NOTE: parenthesized on purpose — `a && b || c && d` parses as `(a && b) || (c && d)`,
// which reads as one accidental OR of two shapes; the checkpoint check is a single
// shape (labelSurfaceInjections appends via `append('user/message', labeled, ...)`,
// so the replacement's source lives at `e.data.source`).
const replacedCheckpoints = session.snapshotEvents().filter(e =>
  e.type === 'user/message' && e.surfaceOp?.op === 'replace' && e.data.source?.kind === 'compact-checkpoint')
assert.equal(replacedCheckpoints.length, 0, 'compact-checkpoint never replaced')

session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
// 3. the stored form must pass dsh's own relationship validator.
const { sessionFormatCatalog } = await imp('session/session-format-catalog')
const header = sessionFormatCatalog.encodeCurrentHeader(session.header, session.inheritedEventCount)
const events = session.snapshotEvents().map(e => sessionFormatCatalog.encodeCurrentEvent(e))
fmt.assertReleasedV4Relationships({ header, events }, new Set(fmt.RELEASED_V3_EVENT_TYPES))
// 4. masking left a ledgered trail (maskResults itself records only errors; index.js ledgers batches).
console.log('real-session: mask + attribution + ledger plugin record leave a valid dsh log')
