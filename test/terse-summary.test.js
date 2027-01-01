import './helpers/test-home.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { swapTerseInstruction, installTerseSummarizer, TERSE_COMPACTION_INSTRUCTION, CORE_INSTRUCTION_MARKER } from '../src/compaction/terse-summary.js'

// terse compaction instruction: swap only touches a compaction call whose final
// user message is the core instruction; the terse text keeps the 8 sections +
// the three proposal edits.
{
  const coreMsg = { role: 'user', content: [{ type: 'text', text: CORE_INSTRUCTION_MARKER + ' rest of core instruction' }] }
  const compactionOpts = { purpose: 'compaction', messages: [{ role: 'system', content: 'sys' }, coreMsg] }
  const swapped = swapTerseInstruction(compactionOpts)
  assert.notEqual(swapped, compactionOpts, 'returns a new object')
  assert.equal(compactionOpts.messages[1].content[0].text.startsWith(CORE_INSTRUCTION_MARKER), true, 'original untouched')
  const last = swapped.messages[swapped.messages.length - 1]
  assert.equal(last.content[0].text, TERSE_COMPACTION_INSTRUCTION, 'final user message replaced')
  assert.equal(swapped.messages.length, 2, 'message count unchanged (cache prefix intact)')
  assert.equal(swapped.messages[0].content, 'sys', 'leading messages untouched')
  // the three proposal edits are present
  assert.ok(TERSE_COMPACTION_INSTRUCTION.includes('Output TEXT ONLY: never call a tool'), 'edit 1: text-only role line')
  assert.ok(TERSE_COMPACTION_INSTRUCTION.includes('running tallies that must survive'), 'edit 2: tallies')
  assert.ok(TERSE_COMPACTION_INSTRUCTION.includes('COPY-ONLY'), 'edit 3: copy-only numbers')
  // all 8 sections still present
  for (const s of ['## Primary Request and Intent', '## Key Technical Concepts', '## Files and Code', '## Errors and Fixes', '## Pending Jobs', '## Current Work', '## Next Step', '## Critical Context']) {
    assert.ok(TERSE_COMPACTION_INSTRUCTION.includes(s), `section kept: ${s}`)
  }
  // non-matching requests pass through untouched
  const chatOpts = { purpose: 'chat', messages: [coreMsg] }
  assert.equal(swapTerseInstruction(chatOpts), chatOpts, 'non-compaction purpose untouched')
  const otherUser = { purpose: 'compaction', messages: [{ role: 'user', content: 'hello' }] }
  assert.equal(swapTerseInstruction(otherUser), otherUser, 'compaction without core instruction untouched')
  const strContent = { purpose: 'compaction', messages: [{ role: 'user', content: CORE_INSTRUCTION_MARKER }] }
  assert.equal(swapTerseInstruction(strContent).messages[0].content, TERSE_COMPACTION_INSTRUCTION, 'string content replaced')
  console.log('terse-summary swap ok')
}
// installTerseSummarizer wraps ctx.llm.stream once and routes compaction calls through the swap
{
  const seen = []
  const llm = { stream(opts) { seen.push(opts); return (async function* () {})() } }
  const ctx = { get: name => (name === 'llm' ? llm : undefined) }
  assert.equal(installTerseSummarizer(ctx), true, 'first install wraps')
  assert.equal(installTerseSummarizer(ctx), false, 'second install is a no-op')
  const coreOpts = { purpose: 'compaction', messages: [{ role: 'user', content: [{ type: 'text', text: CORE_INSTRUCTION_MARKER }] }] }
  for await (const _ of llm.stream(coreOpts)) { /* drain */ }
  assert.equal(seen[0].messages[0].content[0].text, TERSE_COMPACTION_INSTRUCTION, 'stream call sees the terse instruction')
  console.log('terse-summary install ok')
}

// terse-summary: re-installing with enabled=false keeps the wrapper but stops
// the swap (a live `terseSummary: false` settings change takes effect without
// a restart); re-enabling applies it again. Never double-wrapped.
{
  const seen = []
  const llm = { stream(opts) { seen.push(opts); return (async function* () {})() } }
  const ctx = { get: name => (name === 'llm' ? llm : undefined) }
  assert.equal(installTerseSummarizer(ctx), true, 'first install wraps')
  assert.equal(installTerseSummarizer(ctx, false), false, 're-install updates the flag, does not double-wrap')
  const coreOpts = { purpose: 'compaction', messages: [{ role: 'user', content: [{ type: 'text', text: CORE_INSTRUCTION_MARKER }] }] }
  for await (const _ of llm.stream(coreOpts)) { /* drain */ }
  assert.equal(seen[0].messages[0].content[0].text, CORE_INSTRUCTION_MARKER, 'disabled: core instruction passes through')
  assert.equal(installTerseSummarizer(ctx, true), false, 're-enable updates the flag')
  for await (const _ of llm.stream(coreOpts)) { /* drain */ }
  assert.equal(seen[1].messages[0].content[0].text, TERSE_COMPACTION_INSTRUCTION, 're-enabled: swap applies again')
  console.log('terse-summary enable-flag ok')
}

// W10: terse-summary canary — warns once when compaction requests flow but
// none matched the marker; stays quiet while some match.
{
  const { createTerseCanary } = await import('../src/compaction/terse-summary.js')
  const state = { compactionRequests: 0, unmatched: 0, warned: false }
  let warns = 0
  const canary = createTerseCanary({ threshold: 3, warn: () => { warns += 1 }, readState: () => state })
  assert.equal(canary.check(), false, 'below threshold: quiet')
  state.compactionRequests = 3; state.unmatched = 1
  assert.equal(canary.check(), false, 'some matched: swap alive, quiet')
  state.unmatched = 3
  assert.equal(canary.check(), true, 'all unmatched: warn')
  assert.equal(warns, 1)
  assert.equal(canary.check(), false, 'warn only once')
  // The wrapper chain counts: a compaction request with the wrong marker
  // bumps the module canary; the right marker does not.
  const { installTerseSummarizer, terseCanaryState, CORE_INSTRUCTION_MARKER } = await import('../src/compaction/terse-summary.js')
  const before = { ...terseCanaryState() }
  const seen = []
  const llm = { stream: options => { seen.push(options); return 'ok' } }
  installTerseSummarizer({ get: () => llm }, true)
  llm.stream({ purpose: 'compaction', messages: [{ role: 'user', content: 'some reworded instruction' }] })
  llm.stream({ purpose: 'compaction', messages: [{ role: 'user', content: CORE_INSTRUCTION_MARKER + ' rest' }] })
  llm.stream({ purpose: 'chat', messages: [{ role: 'user', content: 'hi' }] })
  const cs = terseCanaryState()
  // The canary state is a process singleton (other tests stream through it
  // too), so assert the DELTA this block produced.
  assert.equal(cs.compactionRequests - before.compactionRequests, 2, 'only compaction-purpose requests counted')
  assert.equal(cs.unmatched - before.unmatched, 1, 'only the non-matching one counted as unmatched')
  console.log('W10 terse canary ok')
}

// Terse swap, notices, loop guard: nothing silent.
{
  const { installTerseSummarizer: install, TERSE_COMPACTION_INSTRUCTION: TERSE, CORE_INSTRUCTION_MARKER: MARK, TERSE_VARIANT } = await import('../src/compaction/terse-summary.js')
  const { sha256, ledgerPath } = await import('../src/infra/ledger.js')
  const calls = []
  const llm = { stream: o => { calls.push(o); return (async function* () {})() } }
  install({ get: () => llm }, true)
  const core = { purpose: 'compaction', messages: [{ role: 'user', content: [{ type: 'text', text: `${MARK} blah` }] }] }
  llm.stream(core)
  const rows = readFileSync(ledgerPath(null), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(e => e.kind === 'terse-swap')
  assert.equal(rows.at(-1).reason, 'swapped'); assert.equal(rows.at(-1).variant, TERSE_VARIANT); assert.equal(rows.at(-1).instructionSha256, sha256(TERSE))
  llm.stream({ purpose: 'compaction', messages: [{ role: 'user', content: 'reworded by core' }] })
  const rows2 = readFileSync(ledgerPath(null), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(e => e.kind === 'terse-swap')
  assert.equal(rows2.at(-1).reason, 'marker-unmatched', 'a missed swap is ledgered too')
  console.log('terse ledger ok')
}

{
  const { installTerseSummarizer: inst, uninstallTerseSummarizer: uninst, TERSE_COMPACTION_INSTRUCTION: T, terseCanaryState: cs } = await import('../src/compaction/terse-summary.js')
  assert.ok(!T.startsWith('- '), 'no stray leading bullet')
  assert.match(T, /language of the conversation/)
  assert.doesNotMatch(T, /concise English/)
  const llm = { stream: o => o }
  const orig = llm.stream
  const ctx = { get: () => llm }
  assert.equal(inst(ctx), true)
  assert.notEqual(llm.stream, orig)
  assert.equal(uninst(ctx), true)
  assert.equal(llm.stream, orig, 'original restored')
  assert.equal(inst(ctx), true, 'reinstall works after uninstall')
  uninst(ctx)
  // foreign wrapper on top: leave it
  inst(ctx); const mine = llm.stream; llm.stream = o => mine(o); const foreign = llm.stream
  assert.equal(uninst(ctx), false); assert.equal(llm.stream, foreign)
  // unmatched counts only the summarizer shape (final user message)
  const l2 = { stream: o => o }
  inst({ get: () => l2 })
  const before = { ...cs() }
  l2.stream({ purpose: 'compaction', messages: [{ role: 'assistant', content: 'x' }] })
  assert.equal(cs().compactionRequests, before.compactionRequests, 'non-summarizer shape not counted')
  l2.stream({ purpose: 'compaction', messages: [{ role: 'user', content: 'something else' }] })
  assert.equal(cs().unmatched, before.unmatched + 1)
  console.log('E terse install/uninstall ok')
}
