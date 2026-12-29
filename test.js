// Pure unit tests for the cognitex plugin — no live dsh/Ollama session
// needed, since every function under test only takes a session-shaped object
// and a tool-pairing predicate, both faked here.
//
//   node test.js

import assert from 'node:assert/strict'
import { mkdtempSync, utimesSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { summarizeContextUsage } from './context-status.js'
import { selectCompactableRange } from './select-range.js'
import { completedCount, finishedStep, overSafePointRatio } from './safe-point.js'
import { corePolicy, headroomCappedTrigger } from './headroom.js'
import { tunedConfig, scaledSummaryMaxTokens, scaledSummaryCap } from './engine-tune.js'
import { curateCandidates, gateCurate, isMasked, liveRecallIds, MASK_DEFAULTS, MASK_TAG, maskResults, staleToolResults, textChars } from './mask.js'
import { capReadText, readRange, supersededReads } from './reads.js'
import { DEFAULT_SUMMARY_HINTS, SUMMARY_HINTS_SECTION_NAME, trimAssembly, withSummaryHints } from './prompt-trim.js'
import { originalToolResult, recallToolOutput } from './recall.js'
import { compactRange } from './compact.js'
import { snapshot } from './index.js'
import { nextNudge } from './nudge.js'
import { poolPressure, sharedWindow, withWindow } from './shared-pool.js'
import { compactionAnchorText, bigOutputsLine, contextStatusAction, rehydrationHint, splitCurateIds, CURATE_MAX_IDS, pruneRecallLog, RECALL_LOG_MAX_ENTRIES, reapFullOutputDir, FULL_OUTPUT_MAX_AGE_MS, capBashDecision, noteCompaction, compactionCountOf, loadCompactionCounts, renderContextStatus } from './index.js'
import { swapTerseInstruction, installTerseSummarizer, TERSE_COMPACTION_INSTRUCTION, CORE_INSTRUCTION_MARKER } from './terse-summary.js'
import { mkdtempSync as mkHome, statSync } from 'node:fs'
// Everything the plugin persists (ledger, saved bash output) goes to a scratch dir, never ~/.dsh.
process.env.COGNITEX_HOME = mkHome(join(tmpdir(), 'cognitex-test-home-'))
const COGNITEX_TEST_HOME = process.env.COGNITEX_HOME

/**
 * A tiny append-only session double: events by seq, a surface of seqs, and
 * `append` honouring `surfaceOp: replace` the way dsh does.
 */
function makeLiveSession(specs) {
  const events = []
  const surface = { nodes: [] }
  const push = (type, data, opts = {}) => {
    const event = { seq: events.length, type, data, ...(opts.sourceEventSeqs ? { sourceEventSeqs: opts.sourceEventSeqs } : {}) }
    events.push(event)
    const op = opts.surfaceOp
    if (op && op.op === 'replace') {
      const i = surface.nodes.indexOf(op.startSeq)
      surface.nodes.splice(i, 1, event.seq)
    } else if (type !== 'compaction/prune') {
      surface.nodes.push(event.seq)
    }
    return event
  }
  for (const spec of specs) push(spec.type, spec.data ?? {})
  return {
    surface,
    events,
    eventAt: seq => events[seq],
    deriveEventMessage: event => event.data.message,
    append: push,
  }
}
const toolResult = text => ({ type: 'tool/result', data: { message: { role: 'tool', content: [{ type: 'text', text }] } } })
const step = { type: 'assistant/message', data: { message: { role: 'assistant', content: [] } } }

/**
 * @param {{ type: string }[]} events - event at index i has seq i.
 * @returns {{ surface: { nodes: number[] }, eventAt: (seq: number) => { type: string } | undefined }}
 */
function makeSession(events) {
  return {
    surface: { nodes: events.map((_, seq) => seq) },
    eventAt: seq => events[seq],
  }
}

const alwaysBalanced = () => true
const neverBalanced = () => false

async function main() {
  console.log('1) empty surface -> null...')
  assert.equal(selectCompactableRange(makeSession([]), alwaysBalanced), null)

  console.log('2) system head only, nothing else -> null...')
  assert.equal(
    selectCompactableRange(makeSession([{ type: 'system/message' }]), alwaysBalanced),
    null,
  )

  console.log('3) system head + 4 messages, always balanced -> excludes head and last node...')
  {
    const session = makeSession([
      { type: 'system/message' },
      { type: 'user/message' },
      { type: 'assistant/message' },
      { type: 'user/message' },
      { type: 'assistant/message' },
    ])
    const range = selectCompactableRange(session, alwaysBalanced)
    assert.deepEqual(range, { start: 1, end: 3 }, 'keeps seq 0 (system head) and seq 4 (last node) out')
  }

  console.log('4) no system head -> range can start at seq 0...')
  {
    const session = makeSession([
      { type: 'user/message' },
      { type: 'assistant/message' },
      { type: 'user/message' },
    ])
    const range = selectCompactableRange(session, alwaysBalanced)
    assert.deepEqual(range, { start: 0, end: 1 })
  }

  console.log('5) walks back past unbalanced boundaries to the nearest balanced one...')
  {
    const session = makeSession([
      { type: 'system/message' },
      { type: 'user/message' },
      { type: 'assistant/message' }, // seq 2 - only balanced boundary
      { type: 'tool/call' },
      { type: 'tool/result' },
      { type: 'assistant/message' },
    ])
    const balancedOnlyAtTwo = (_session, seq) => seq === 2
    const range = selectCompactableRange(session, balancedOnlyAtTwo)
    assert.deepEqual(range, { start: 1, end: 1 })
  }

  console.log('6) never balanced before the head -> null...')
  {
    const session = makeSession([
      { type: 'system/message' },
      { type: 'user/message' },
      { type: 'assistant/message' },
    ])
    assert.equal(selectCompactableRange(session, neverBalanced), null)
  }

  console.log('7) only one non-head node -> null (the single node is always retained)...')
  {
    const session = makeSession([
      { type: 'system/message' },
      { type: 'user/message' },
    ])
    assert.equal(selectCompactableRange(session, alwaysBalanced), null)
  }

  console.log('8) context_status: no projection state (service not mounted) -> unavailable...')
  assert.deepEqual(summarizeContextUsage(undefined), { available: false })

  console.log('9) context_status: no request logged yet -> surfaceTokens only, no window...')
  {
    const result = summarizeContextUsage({ surfaceTokens: 120 })
    assert.deepEqual(result, { available: true, usedTokens: 120, estimated: true })
  }

  console.log('10) context_status: window known, no usage sample yet -> surfaceTokens, estimated...')
  {
    const result = summarizeContextUsage({ contextWindow: 10_000, surfaceTokens: 500 })
    assert.deepEqual(result, {
      available: true, contextWindow: 10_000, usedTokens: 500, percentUsed: 5, estimated: true,
    })
  }

  console.log('11) context_status: real usage sample -> pressure + surface delta, not estimated...')
  {
    // 1000 prompt tokens sampled when surface was 800; surface has since grown to 950
    // (e.g. new tool output) -> projected usage = 1000 + (950 - 800) = 1150.
    const result = summarizeContextUsage({
      contextWindow: 10_000,
      pressureTokens: 1_000,
      sampledSurfaceTokens: 800,
      surfaceTokens: 950,
    })
    assert.deepEqual(result, {
      available: true, contextWindow: 10_000, usedTokens: 1_150, percentUsed: 11.5, estimated: false,
    })
  }

  console.log('12) context_status: surface shrank below the sample (e.g. compaction) -> clamped to 0...')
  {
    const result = summarizeContextUsage({
      contextWindow: 10_000,
      pressureTokens: 200,
      sampledSurfaceTokens: 5_000,
      surfaceTokens: 100,
    })
    assert.equal(result.usedTokens, 0)
  }

  console.log('12b) context_status: ratio -> ONE concrete next action (incl. shared-pool)...')
  {
    const v = (extra) => ({ available: true, contextWindow: 10_000, usedTokens: 5_000, percentUsed: 50, ...extra })
    // Past the safe point -> compact_now.
    assert.match(contextStatusAction(v({ safePointRatio: 0.4, percentUsed: 95 })), /compact_now/, 'past safe point -> compact_now')
    assert.match(contextStatusAction(v({ safePointRatio: 0.4, percentUsed: 95 })), /95% of window/, 'states the ratio')
    // Under the safe point -> room to finish the step.
    assert.match(contextStatusAction(v({ safePointRatio: 0.4, percentUsed: 30 })), /you have room/, 'under safe point -> room')
    assert.doesNotMatch(contextStatusAction(v({ safePointRatio: 0.4, percentUsed: 30 })), /compact_now/, 'no compact_now under the point')
    // No safe point (ratio disabled) but the shared pool is tight -> curate.
    assert.match(contextStatusAction(v({ poolTight: true, poolOthers: 3 })), /pool is tight/, 'tight pool -> curate')
    assert.match(contextStatusAction(v({ poolTight: true, poolOthers: 3 })), /curate/, 'points at curate')
    assert.match(contextStatusAction(v({ poolTight: true, poolOthers: 3 })), /2 other chats/, 'names the other chats')
    // No safe point, pool fine (or unknown) -> room.
    assert.match(contextStatusAction(v({ poolTight: false })), /you have room/, 'pool fine -> room')
    assert.match(contextStatusAction(v({})), /you have room/, 'nothing actionable -> still one line')
  }

  console.log('context_status: names the biggest visible outputs as curate ids...')
  {
    const ev = (seq, text) => ({ seq, type: 'tool/result', toolCallId: `c${seq}`, message: { role: 'tool', toolCallId: `c${seq}`, content: [{ type: 'text', text }] } })
    const events = [ev(3, 'a'.repeat(9000)), ev(5, 'b'.repeat(3000)), ev(7, 'tiny')]
    const session = {
      surface: { nodes: events.map(e => e.seq) },
      eventAt: seq => events.find(e => e.seq === seq),
      deriveEventMessage: e => e.message,
    }
    const line = bigOutputsLine(session, { minChars: 2000, neverMask: [] })
    assert.match(line, /curate ids\): 3 .*~2,250 tok; 5 /, 'largest first, with ids')
    assert.doesNotMatch(line, /7 /, 'tiny result left out')
    assert.equal(bigOutputsLine(session, false), undefined, 'mask off -> no line')
  }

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

  console.log('safe-point: completed count, step detection, ratio gate...')
  {
    const todos = s => ({ todos: s.map(status => ({ content: 'x', status })) })
    assert.equal(completedCount(todos(['completed', 'in_progress', 'completed'])), 2)
    assert.equal(completedCount(undefined), 0)
    assert.equal(completedCount({ todos: 'nope' }), 0)
    assert.equal(finishedStep(undefined, 1), true, 'first completion counts')
    assert.equal(finishedStep(1, 1), false, 'status-only rewrite is not a finished step')
    assert.equal(finishedStep(3, 0), false, 'new list resets, not a step')
    assert.equal(overSafePointRatio({ available: true, percentUsed: 55 }, 0.5), true)
    assert.equal(overSafePointRatio({ available: true, percentUsed: 40 }, 0.5), false)
    assert.equal(overSafePointRatio({ available: true, usedTokens: 9 }, 0.5), false, 'unknown window -> no')
    assert.equal(overSafePointRatio({ available: false }, 0.5), false)
  }

  console.log('13) budget: keeps a recent tail of >= retainTokens...')
  {
    // head + 6 nodes of 10 tokens each; keep >= 25 -> last 3 retained
    const session = makeSession([{ type: 'system/message' }, ...Array(6).fill({ type: 'user/message' })])
    const priced = session.surface.nodes.map((seq, i) => ({ seq, tokens: 10 }))
    const range = selectCompactableRange(session, alwaysBalanced, { nodes: priced, retainTokens: 25 })
    assert.deepEqual(range, { start: 1, end: 3 })
  }

  console.log('14) budget: whole history fits the tail budget -> null...')
  {
    const session = makeSession([{ type: 'system/message' }, ...Array(3).fill({ type: 'user/message' })])
    const priced = session.surface.nodes.map((seq, i) => ({ seq, tokens: 10 }))
    assert.equal(selectCompactableRange(session, alwaysBalanced, { nodes: priced, retainTokens: 100 }), null)
  }

  console.log('15) budget: stale pricing (seqs do not match the surface) -> final node only...')
  {
    const session = makeSession([{ type: 'system/message' }, ...Array(6).fill({ type: 'user/message' })])
    const stale = [{ seq: 99, tokens: 10 }, { seq: 98, tokens: 10 }]
    const range = selectCompactableRange(session, alwaysBalanced, { nodes: stale, retainTokens: 25 })
    assert.deepEqual(range, { start: 1, end: 5 })
  }

  console.log('headroom: default 65k headroom caps the trigger on small windows...')
  {
    const defaults = { headroomTokens: 65_536, thresholdRatio: 0.8, modelPolicies: [] }
    const capped = headroomCappedTrigger(131_072, corePolicy(defaults, undefined))
    assert.equal(capped.triggerTokens, 65_536)
    assert.equal(capped.triggerPercent, 50)
    assert.equal(capped.suggestedHeadroom, 6144)
    assert.equal(headroomCappedTrigger(1_000_000, defaults), undefined, 'big window: ratio wins')
    assert.equal(
      headroomCappedTrigger(131_072, { headroomTokens: 6144, thresholdRatio: 0.8 }),
      undefined,
      'fixed headroom: no warning',
    )
    const withOverride = {
      ...defaults,
      modelPolicies: [{ provider: 'ollama', model: 'qwen', headroomTokens: 4096 }],
    }
    assert.equal(corePolicy(withOverride, { provider: 'ollama', model: 'qwen' }).headroomTokens, 4096)
    assert.equal(corePolicy(withOverride, { provider: 'x', model: 'y' }).headroomTokens, 65_536)
    assert.equal(corePolicy(undefined, undefined), undefined)
  }

  console.log('select-range: retained tail...')
  {
    const session = makeSession([
      { type: 'system/message' }, { type: 'user/message' }, { type: 'user/message' },
      { type: 'user/message' }, { type: 'user/message' },
    ])
    const nodes = [0, 1, 2, 3, 4].map(seq => ({ seq, tokens: 100 }))
    assert.deepEqual(
      selectCompactableRange(session, alwaysBalanced, { nodes, retainTokens: 200 }),
      { start: 1, end: 2 },
      'keeps the newest 200 tokens (two nodes)',
    )
    assert.equal(
      selectCompactableRange(session, alwaysBalanced, { nodes, retainTokens: 10_000 }),
      null,
      'everything fits the tail: nothing to compact',
    )
    assert.deepEqual(
      selectCompactableRange(session, alwaysBalanced, { nodes: nodes.slice(1), retainTokens: 200 }),
      { start: 1, end: 3 },
      'mismatched pricing falls back to keep-last-node',
    )
  }

  console.log('engine-tune: shrink headroom + summary cap, keep lower user values...')
  {
    const stock = { headroomTokens: 65_536, maxTokens: 65_536, thresholdRatio: 0.8 }
    assert.deepEqual(tunedConfig(stock, 16_384), { headroomTokens: 16_384, maxTokens: 16_384, thresholdRatio: 0.8 })
    assert.equal(tunedConfig({ headroomTokens: 4096, maxTokens: 8192 }, 16_384), undefined, 'already lower: untouched')
    assert.deepEqual([65_536, 131_072, 262_144, 1_000_000, undefined].map(scaledSummaryMaxTokens), [4096, 6144, 12_288, 16_384, 16_384], 'headroom scales with the window')
    assert.equal(tunedConfig(tunedConfig(stock, 16_384), 16_384), undefined, 'idempotent')
    assert.equal(tunedConfig(undefined, 16_384), undefined)
  }

  console.log('engine-tune: summary cap decoupled from headroom (~12%, floor 4096)...')
  {
    assert.deepEqual([65_536, 131_072, 262_144, 32_768, undefined].map(scaledSummaryCap), [7168, 15_360, 16_384, 4096, 16_384], 'cap scales with the window, floors at 4096')
    const stock = { headroomTokens: 65_536, maxTokens: 65_536, thresholdRatio: 0.8 }
    assert.deepEqual(tunedConfig(stock, 4096, 7168), { headroomTokens: 4096, maxTokens: 7168, thresholdRatio: 0.8 }, 'headroom and cap set independently')
    assert.deepEqual(tunedConfig(stock, 4096), { headroomTokens: 4096, maxTokens: 4096, thresholdRatio: 0.8 }, 'cap defaults to the headroom (explicit override)')
    assert.equal(tunedConfig({ headroomTokens: 4096, maxTokens: 7168 }, 4096, 7168), undefined, 'already at target: untouched')
    // At 64k the trigger lands at min(65536*0.8, 65536-16384-4096) = 45056 tokens;
    // the summary call then has 65536-45056 = 20480 tokens of window left — the
    // 7168 cap fits with margin.
    assert.ok(7168 <= 65_536 - 45_056, 'summary cap fits inside the window at the trigger point')
  }

  console.log('mask: only old, big, unmasked results; batched; recall restores...')
  {
    const big = 'x'.repeat(5000)
    const session = makeLiveSession([
      { type: 'system/message' },
      toolResult(big), // seq 1: 5 steps old
      toolResult('small'), // seq 2: too small
      step, step, step, step,
      toolResult(big), // seq 7: 1 step old
      step,
    ])
    const options = { afterSteps: 4, minChars: 2000 }
    const stale = staleToolResults(session, options)
    assert.deepEqual(stale.map(c => c.seq), [1])

    const result = maskResults(session, stale, {
      previewChars: 100,
      estimate: m => Math.ceil(m.content.map(b => b.text ?? '').join('').length / 4),
      freeze: m => m,
    })
    assert.equal(result.masked, 1)
    assert.ok(result.tokensSaved > 1000)
    const replacedSeq = session.surface.nodes[1]
    assert.notEqual(replacedSeq, 1, 'surface now points at the replacement')
    const masked = session.eventAt(replacedSeq).data.message.content[0].text
    assert.ok(masked.includes(MASK_TAG) && masked.includes('id "1"'))
    assert.ok(masked.length < 600)
    assert.equal(session.events[replacedSeq - 1].type, 'compaction/prune', 'shadow price lands right before')
    assert.deepEqual(staleToolResults(session, options), [], 'already masked: not again')

    assert.equal(originalToolResult(session, replacedSeq).seq, 1, 'walks back to the original')
    const recalled = recallToolOutput(session, `seq ${replacedSeq}`)
    assert.equal(recalled.found, true)
    assert.equal(recalled.text, big)
    assert.equal(recallToolOutput(session, '1').text, big)
    assert.equal(recallToolOutput(session, 'nope').found, false)
    assert.equal(recallToolOutput(session, '0').found, false, 'system message is not a tool result')
  }

  console.log('13a) T5: stale read masked before equally-sized stale bash; ask_user_question never masked...')
  {
    const toolCallMessage = calls => ({
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: calls.map(c => ({ type: 'tool-call', id: c.id, name: c.name, arguments: '{}' })) } },
    })
    const namedResult = (id, text) => ({
      type: 'tool/result',
      data: { message: { role: 'tool', toolCallId: id, content: [{ type: 'text', text }] } },
    })

    const session = makeLiveSession([
      { type: 'system/message' }, // 0
      toolCallMessage([{ id: 'r', name: 'read' }, { id: 'b', name: 'bash' }, { id: 'q', name: 'ask_user_question' }]), // 1
      namedResult('r', 'r'.repeat(5000)), // 2: read, 5000 chars
      namedResult('b', 'b'.repeat(5000)), // 3: bash, 5000 chars
      namedResult('q', 'q'.repeat(50000)), // 4: ask_user_question, huge
      step, step, step, step, // 5-8: four model steps -> results are 4 steps old
    ])

    // With the default neverMask, ask_user_question is excluded; read comes before bash.
    const stale = staleToolResults(session, { afterSteps: 4, minChars: 2000, neverMask: MASK_DEFAULTS.neverMask })
    assert.deepEqual(stale.map(c => c.seq), [2, 3], 'read before bash, ask_user_question excluded')
    assert.deepEqual(stale.map(c => c.weight), [3, 1], 'read weight 3, bash weight 1')

    // Without neverMask the huge ask_user_question becomes a candidate: read
    // (weight 3) first, then within the cautious weight-1 group the bigger one
    // (ask_user_question, 50k) before the smaller bash (5k).
    const all = staleToolResults(session, { afterSteps: 4, minChars: 2000, neverMask: [] })
    assert.deepEqual(all.map(c => c.seq), [2, 4, 3], 'no denylist: read, then bigger-ask first, then bash')
    assert.equal(all.find(c => c.seq === 4).weight, 1, 'ask_user_question falls back to the cautious weight')

    // A read is masked before an equally-sized bash even when the read is newer
    // (larger seq): weight dominates recency.
    const session2 = makeLiveSession([
      { type: 'system/message' },
      toolCallMessage([{ id: 'b', name: 'bash' }, { id: 'r', name: 'read' }]),
      namedResult('b', 'b'.repeat(5000)), // 2: bash (older)
      namedResult('r', 'r'.repeat(5000)), // 3: read (newer)
      step, step, step, step,
    ])
    const order = staleToolResults(session2, { afterSteps: 4, minChars: 2000, neverMask: [] })
    assert.deepEqual(order.map(c => c.seq), [3, 2], 'cheaper-to-restore (read) first despite being newer')
  }

  console.log('14) T6: adaptive masking — recall log steers the mask policy...')
  {
    const { adaptiveMasking, ADAPTIVE_DEFAULT_MIN_SAMPLES } = await import('./adaptive.js')

    // Pure policy: a never-recalled class (all 0) is biased toward masking; a
    // twice-recalled class (any >=2) is kept visible longer (age gate doubled);
    // below minSamples the class is untouched (pure fixed heuristic).
    const never = adaptiveMasking(
      [{ name: 'read', count: 0, masked: true }, { name: 'read', count: 0, masked: true }, { name: 'read', count: 0, masked: true }],
      { minSamples: ADAPTIVE_DEFAULT_MIN_SAMPLES },
    )
    assert.equal(never.weightBonus.read, 1, 'never-recalled class biased toward masking')
    assert.equal(never.afterStepsMultiplier.read, undefined, 'never-recalled class does not extend age')

    const often = adaptiveMasking(
      [{ name: 'bash', count: 2, masked: true }, { name: 'bash', count: 0, masked: true }, { name: 'bash', count: 3, masked: true }],
      { minSamples: ADAPTIVE_DEFAULT_MIN_SAMPLES },
    )
    assert.equal(often.afterStepsMultiplier.bash, 2, 'twice-recalled class kept visible longer')
    assert.equal(often.weightBonus.bash, undefined, 'twice-recalled class is not masked sooner')

    const sparse = adaptiveMasking(
      [{ name: 'read', count: 0, masked: true }, { name: 'read', count: 0, masked: true }],
      { minSamples: ADAPTIVE_DEFAULT_MIN_SAMPLES },
    )
    assert.deepEqual(sparse, { afterStepsMultiplier: {}, weightBonus: {} }, 'below minSamples -> pure heuristic')

    // Unmasked entries (ids that were never hidden) carry no signal.
    const unmasked = adaptiveMasking([{ name: 'read', count: 0, masked: false }], { minSamples: 1 })
    assert.deepEqual(unmasked, { afterStepsMultiplier: {}, weightBonus: {} }, 'unmasked ids contribute no samples')

    const toolCallMessage = calls => ({
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: calls.map(c => ({ type: 'tool-call', id: c.id, name: c.name, arguments: '{}' })) } },
    })
    const namedResult = (id, text) => ({
      type: 'tool/result',
      data: { message: { role: 'tool', toolCallId: id, content: [{ type: 'text', text }] } },
    })

    // Integration: a never-recalled class is masked before an equal-size
    // un-learned class (weight bonus lifts it above the fixed order).
    // Integration: a never-recalled class is masked before an equal-size
    // un-learned class. Both base weight 1; without the bonus the older one
    // (job_output) is first, with it the learned-safe bash overtakes it.
    const sOrder = makeLiveSession([
      { type: 'system/message' },
      toolCallMessage([{ id: 'j', name: 'job_output' }, { id: 'b', name: 'bash' }]),
      namedResult('j', 'j'.repeat(5000)), // 2: job_output (older, un-learned)
      namedResult('b', 'b'.repeat(5000)), // 3: bash (newer, never-recalled class)
      step, step, step, step,
    ])
    const plain = staleToolResults(sOrder, { afterSteps: 4, minChars: 2000, neverMask: [] })
    assert.deepEqual(plain.map(c => c.seq), [2, 3], 'no bonus: stable oldest-first')
    const boosted = staleToolResults(sOrder, { afterSteps: 4, minChars: 2000, neverMask: [], weightBonus: { bash: 1 } })
    assert.deepEqual(boosted.map(c => c.seq), [3, 2], 'never-recalled bash masked before un-learned job_output')
    assert.deepEqual(boosted.map(c => c.weight), [2, 1], 'bonus lifts the learned class above the rest')

    // A twice-recalled class is kept visible past the normal age gate: the same
    // read is a candidate at the base gate but not at the doubled one.
    const sAge = makeLiveSession([
      { type: 'system/message' },
      toolCallMessage([{ id: 'r', name: 'read' }]),
      namedResult('r', 'r'.repeat(5000)), // 2: read, 4 steps old
      step, step, step, step,
    ])
    const base = staleToolResults(sAge, { afterSteps: 4, minChars: 2000, neverMask: [] })
    assert.equal(base.length, 1, 'at the base gate the read is a candidate')
    const doubled = staleToolResults(sAge, { afterSteps: 4, minChars: 2000, neverMask: [], afterStepsByName: { read: 8 } })
    assert.equal(doubled.length, 0, 'at the doubled gate the read is kept visible')
  }

  console.log('14b) T6: parseAdaptiveConfig — strict on unrecognized types...')
  {
    const { parseAdaptiveConfig } = await import('./index.js')
    const { ADAPTIVE_DEFAULT_MIN_SAMPLES } = await import('./adaptive.js')
    assert.deepEqual(parseAdaptiveConfig(true), { enabled: true, minSamples: ADAPTIVE_DEFAULT_MIN_SAMPLES }, 'true -> on, default floor')
    assert.deepEqual(parseAdaptiveConfig(undefined), { enabled: true, minSamples: ADAPTIVE_DEFAULT_MIN_SAMPLES }, 'absent -> on, default floor')
    assert.deepEqual(parseAdaptiveConfig(false), { enabled: false, minSamples: ADAPTIVE_DEFAULT_MIN_SAMPLES }, 'false -> off')
    assert.deepEqual(parseAdaptiveConfig({ minSamples: 5 }), { enabled: true, minSamples: 5 }, 'object -> on, custom floor')
    // Unrecognized types (e.g. a YAML string "false") throw instead of silently
    // becoming { enabled: true }.
    for (const bad of ['false', 'true', 0, 1, [], null]) {
      assert.throws(() => parseAdaptiveConfig(bad), /adaptive must be true, false, or \{ minSamples \}/, `bad type ${JSON.stringify(bad)} throws`)
    }
    // A malformed minSamples still throws its specific error.
    assert.throws(() => parseAdaptiveConfig({ minSamples: 0 }), /minSamples must be a positive integer/, 'minSamples 0 throws')
  }

  console.log('15) T7: summaryHints — compaction guidance section injected after trim...')
  {
    const { parseSummaryHints } = await import('./index.js')

    // Config parsing.
    assert.equal(parseSummaryHints(true), DEFAULT_SUMMARY_HINTS, 'true -> default text')
    assert.equal(parseSummaryHints(undefined), DEFAULT_SUMMARY_HINTS, 'undefined -> default text')
    assert.equal(parseSummaryHints(false), null, 'false -> off')
    assert.equal(parseSummaryHints('  Keep X. '), 'Keep X.', 'string -> trimmed custom text')
    assert.throws(() => parseSummaryHints('   '), /non-empty string/, 'blank string rejected')
    assert.throws(() => parseSummaryHints(42), /summaryHints/, 'number rejected')

    // Section injection: appended once, idempotent on repeat, replaces an
    // earlier instance of the same section.
    const assembly = { sections: [{ name: 'persona', text: 'You are helpful.' }], contexts: [] }
    const withDefault = withSummaryHints(assembly, DEFAULT_SUMMARY_HINTS)
    assert.equal(withDefault.sections.length, 2, 'one section added')
    assert.equal(withDefault.sections.at(-1).name, SUMMARY_HINTS_SECTION_NAME, 'guidance section is appended')
    assert.equal(withDefault.sections.at(-1).text, DEFAULT_SUMMARY_HINTS, 'default text used')
    assert.equal(assembly.sections.length, 1, 'input assembly untouched (pure)')
    assert.equal(withSummaryHints({ sections: [{ name: 'a', order: 5, text: 'x' }], contexts: [] }, 'h').sections.at(-1).order, 6, '0.3 sections need a finite order')

    const again = withSummaryHints(withDefault, 'Custom guidance.')
    assert.equal(again.sections.length, 2, 're-injection replaces, not duplicates')
    assert.equal(again.sections.at(-1).text, 'Custom guidance.', 'custom text respected')

    // The section survives a prompt.trim config that cuts other sections:
    // trim first (drops persona, caps everything), THEN append the hints.
    const trimmed = trimAssembly(assembly, { dropSections: ['persona'], maxSectionChars: 10 })
    const final = withSummaryHints(trimmed, DEFAULT_SUMMARY_HINTS)
    assert.equal(final.sections.filter(s => s.name === 'persona').length, 0, 'persona dropped by trim')
    assert.equal(final.sections.at(-1).name, SUMMARY_HINTS_SECTION_NAME, 'hints survive trim')
    assert.equal(final.sections.at(-1).text, DEFAULT_SUMMARY_HINTS, 'hints not cut')
  }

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
    const { resolveRecallId } = await import('./mask.js')
    const onSurface = makeLiveSession([
      { type: 'system/message' }, // 0
      toolResult('x'.repeat(5000)), // 1
    ])
    maskResults(onSurface, [{ seq: 1, event: onSurface.eventAt(1), message: onSurface.deriveEventMessage(onSurface.eventAt(1)) }],
      { previewChars: 100, estimate: est, freeze: m => m })
    assert.equal(resolveRecallId(onSurface, 1), true, 'masked id resolves (original in log)')
    assert.equal(resolveRecallId(onSurface, 999), false, 'non-tool-result seq does not resolve')
  }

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

  console.log('bash: $TMPDIR full-output dir is reaped by age...')
  {
    const dir = mkdtempSync(join(tmpdir(), 'sc-reap-test-'))
    const fresh = join(dir, 'fresh.txt')
    const stale = join(dir, 'stale.txt')
    const other = join(dir, 'other.txt')
    writeFileSync(fresh, 'fresh')
    writeFileSync(stale, 'stale')
    // A newer file in the same dir must be left alone.
    writeFileSync(other, 'x')
    const now = Date.now()
    // Age the stale file past the max, keep the others current.
    utimesSync(stale, new Date(now - FULL_OUTPUT_MAX_AGE_MS - 1000), new Date(now - FULL_OUTPUT_MAX_AGE_MS - 1000))
    utimesSync(fresh, new Date(now - 1000), new Date(now - 1000))
    utimesSync(other, new Date(now - 1000), new Date(now - 1000))
    const removed = reapFullOutputDir(dir, { now })
    assert.equal(removed, 1, 'only the stale file removed')
    assert.ok(!existsSync(stale), 'stale file gone')
    assert.ok(existsSync(fresh), 'fresh file kept')
    assert.ok(existsSync(other), 'newer file kept')
    // Reaping again is a no-op (nothing left to remove).
    assert.equal(reapFullOutputDir(dir, { now }), 0)
    rmSync(dir, { recursive: true, force: true })
  }

  console.log('bash: cap hook decision transform never throws, caps when it should...')
  {
    const opts = { maxChars: 100, mode: 'head-tail' }
    const big = 'x'.repeat(500)
    const accept = { kind: 'accept', content: [{ type: 'text', text: big }] }
    const exec = { name: 'bash', callId: 'c1' }
    const result = { isError: false, content: [{ type: 'text', text: big }] }
    // A big accepted bash result is capped (marker present, shorter).
    const capped = capBashDecision(exec, result, { ...accept }, opts)
    assert.notEqual(capped, accept, 'a big result is transformed')
    assert.match(capped.content[0].text, /cut \d+ chars/, 'capped text carries the cut marker')
    assert.ok(capped.content[0].text.length < big.length, 'shorter than the original')
    // Malformed content (undefined / non-array) returns the decision untouched,
    // never throwing — this is the whole point of the guard.
    const noContent = { kind: 'accept' }
    assert.equal(capBashDecision(exec, {}, noContent, opts), noContent, 'undefined content: untouched, no throw')
    const strContent = { kind: 'accept', content: 'not an array' }
    assert.equal(capBashDecision(exec, { content: 'not an array' }, strContent, opts), strContent, 'non-array content: untouched, no throw')
    // Not a bash tool or not an accept: untouched. An isError result is capped too.
    const other = { kind: 'accept', content: [{ type: 'text', text: big }] }
    assert.equal(capBashDecision({ name: 'read', callId: 'c2' }, result, other, opts), other, 'non-bash tool: untouched')
    const notAccept = { kind: 'reject', content: [{ type: 'text', text: big }] }
    assert.equal(capBashDecision(exec, result, notAccept, opts), notAccept, 'non-accept decision: untouched')
    const errResult = { isError: true, content: [{ type: 'text', text: big }] }
    const errAccept = { kind: 'accept', content: [{ type: 'text', text: big }] }
    assert.notEqual(capBashDecision(exec, errResult, errAccept, opts), errAccept, 'isError result is capped too (WS-F: failed output is often the largest)')
    // Small text under the cap: untouched.
    const small = { kind: 'accept', content: [{ type: 'text', text: 'tiny' }] }
    assert.equal(capBashDecision(exec, { content: [{ type: 'text', text: 'tiny' }] }, small, opts), small, 'small result: untouched')
  }

  console.log('reads: range parse and line-boundary cap...')
  {
    const text = Array.from({ length: 100 }, (_, i) => `${i + 1}: ${'a'.repeat(50)}`).join('\n')
      + '\n\n(End of file - total 100 lines)'
    assert.deepEqual(readRange(text), { first: 1, last: 100 })
    const capped = capReadText(text, 1000)
    assert.ok(capped.length < 1200)
    const range = readRange(capped)
    assert.equal(range.first, 1)
    assert.ok(capped.endsWith(`Use offset=${range.last + 1} to continue.)`))
    assert.ok(!capped.includes('End of file'), 'stale dsh footer dropped')
    assert.equal(capReadText(text, 100_000), undefined, 'fits: untouched')
  }

  console.log('reads: outdated copies found, newest kept...')
  {
    const lines = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `${from + i}: ${'b'.repeat(40)}`).join('\n')
    const call = (id, name, args) => ({ type: 'tool-call', id, name, arguments: JSON.stringify(args) })
    const assistant = (...calls) => ({ type: 'assistant/message', data: { message: { role: 'assistant', content: calls } } })
    const result = (id, text) => ({ type: 'tool/result', data: { message: { role: 'tool', toolCallId: id, content: [{ type: 'text', text }] } } })
    const session = makeLiveSession([
      { type: 'system/message' },
      assistant(call('c1', 'read', { file_path: 'a.js' })), result('c1', lines(1, 50)), // seq 1,2: covered by c3
      assistant(call('c2', 'read', { file_path: 'b.js' })), result('c2', lines(1, 50)), // seq 3,4: rewritten by c4
      assistant(call('c3', 'read', { file_path: 'a.js' })), result('c3', lines(1, 80)), // seq 5,6: newest a.js
      assistant(call('c4', 'write', { file_path: 'b.js', content: 'x' })), result('c4', 'Updated file'),
      assistant(call('c5', 'read', { file_path: 'a.js', offset: 60 })), result('c5', lines(60, 80)), // partial: keeps c3
    ])
    const found = supersededReads(session, { minChars: 100, isMasked })
    assert.deepEqual(found.map(f => [f.seq, f.reason]), [[2, 'reread'], [4, 'rewritten']])

    maskResults(session, found, { previewChars: 300, estimate: m => JSON.stringify(m).length, freeze: m => m })
    const hidden = session.eventAt(session.surface.nodes[2]).data.message.content[0].text
    assert.ok(hidden.startsWith('[cognitex: old read of a.js lines 1-50 hidden'))
    assert.ok(isMasked([{ type: 'text', text: hidden }], session.eventAt(session.surface.nodes[2]), session))
    assert.deepEqual(supersededReads(session, { minChars: 100, isMasked }), [], 'not hidden twice')
    assert.equal(recallToolOutput(session, session.surface.nodes[2]).text, lines(1, 50))

    // 2026-12-27 review: `edit` counts as a write tool (DEFAULT_WRITE_TOOLS
    // includes it), so a read superseded by an edit of the same file is found.
    const edited = makeLiveSession([
      assistant(call('e1', 'read', { file_path: 'a.js' })), result('e1', lines(1, 50)),
      assistant(call('e2', 'edit', { file_path: 'a.js', old_string: 'a', new_string: 'b' })), result('e2', 'edited'),
    ])
    const foundEdit = supersededReads(edited, { minChars: 100, isMasked })
    assert.deepEqual(foundEdit.map(f => [f.seq, f.reason]), [[1, 'rewritten']], 'edit of the same file supersedes its read')
  }

  console.log('prompt-trim: drop, replace, cut with a visible note...')
  {
    const assembly = {
      sections: [{ name: 'persona', text: 'p' }, { name: 'tool-bash', text: 'x'.repeat(500) }, { name: 'plan', text: 'q' }],
      contexts: [{ name: 'agents-md', text: 'y'.repeat(1000) }],
      variables: {},
    }
    const out = trimAssembly(assembly, { dropSections: ['plan'], sections: { persona: 'P' }, maxContextChars: 100 })
    assert.deepEqual(out.sections.map(s => s.name), ['persona', 'tool-bash'])
    assert.equal(out.sections[0].text, 'P')
    assert.equal(out.sections[1].text.length, 500, 'no section cap set')
    assert.ok(out.contexts[0].text.includes('900 more characters not shown'))
    assert.equal(assembly.sections.length, 3, 'input untouched')
    assert.deepEqual(trimAssembly(assembly, {}).sections, assembly.sections, 'default: nothing cut')
  }

  // trimAssembly: a mistyped cap (not in the zod schema; extra keys stay legal)
  // must leave the entry alone, never slice to a garbage length (2026-12-27 review).
  {
    const assembly = {
      sections: [{ name: 'persona', text: 'x'.repeat(500) }],
      contexts: [{ name: 'agents-md', text: 'y'.repeat(500) }],
      variables: {},
    }
    for (const bad of [true, {}, NaN, 'abc', -5, 0]) {
      const out = trimAssembly(assembly, { maxSectionChars: bad, maxContextChars: bad })
      assert.equal(out.sections[0].text.length, 500, `maxSectionChars ${String(bad)}: untouched`)
      assert.equal(out.contexts[0].text.length, 500, `maxContextChars ${String(bad)}: untouched`)
    }
    // A numeric string is a mistyped value (config is unvalidated) -> untouched.
    const str = trimAssembly(assembly, { maxSectionChars: '100' })
    assert.equal(str.sections[0].text.length, 500, 'numeric-string cap: untouched')
  }

  // compactRange: never writes to the session before compacting (PR #1).
  // A message appended mid-tool-call breaks tool_calls -> tool pairing.
  {
    const appended = []
    const agent = { session: { append: (...args) => { appended.push(args); return {} } } }
    const calls = []
    const compaction = {
      compactRegion: async (start, end, a, signal) => {
        calls.push({ start, end, a, signal })
        return { shadowedSeqs: [3, 4, 5], shadowedTokenCount: 1200 }
      },
    }
    const signal = new AbortController().signal
    const out = await compactRange(compaction, agent, { start: 3, end: 6 }, signal)
    assert.deepEqual(appended, [], 'nothing appended to the session')
    assert.deepEqual(calls, [{ start: 3, end: 6, a: agent, signal }])
    assert.deepEqual(out, { compacted: true, shadowedCount: 3, shadowedTokenCount: 1200 })
    console.log('ok compactRange appends nothing mid-tool-call')
  }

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

  console.log('\nall passed.')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})

// bash cap: head + tail kept, middle cut, pointer to saved file
{
  const { BASH_ERROR_TAIL_LINES, BASH_ERROR_LINE_PATTERN, capBashText } = await import('./reads.js')
  const text = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join('\n') + '\nERROR: boom exit 1'
  const out = capBashText(text, 4000, '/tmp/x.txt')
  assert.ok(out.length < 4300, `capped size ${out.length}`)
  assert.ok(out.startsWith('line 0\n'), 'head kept')
  assert.ok(out.endsWith('ERROR: boom exit 1'), 'tail (error) kept')
  // T8: explicit full-log override — marker names the path and how to page it.
  assert.match(out, /Full output \(\d+ chars\) saved to \/tmp\/x\.txt/)
  assert.match(out, /use the read or grep tool on that path \(read takes offset/)
  assert.equal(capBashText('short', 4000), undefined, 'fits: untouched')

  // T8 errors mode: a mostly-noise log with error lines in the MIDDLE (far from
  // the tail). Errors-only is much smaller than head-tail, so it is chosen;
  // error lines + last N kept, everything else dropped.
  const top = Array.from({ length: 1500 }, (_, i) => `info line ${i}`).join('\n')
  const bottom = Array.from({ length: 1500 }, (_, i) => `info line ${1500 + i}`).join('\n')
  const errLog = `${top}\nFATAL: crash at step 3\nTraceback (most recent call last):\n  File x\n${bottom}\nline tail1\nline tail2`
  const errOut = capBashText(errLog, 4000, '/tmp/e.txt', { mode: 'errors' })
  assert.ok(errOut.length < 4000, `errors-only is small (${errOut.length})`)
  assert.ok(errOut.includes('FATAL: crash at step 3'), 'middle error line kept')
  assert.ok(errOut.includes('Traceback (most recent call last):'), 'traceback line kept')
  assert.ok(errOut.includes('line tail2'), 'last-N tail kept')
  assert.ok(!errOut.includes('info line 10'), 'head noise dropped')
  assert.ok(!errOut.includes('info line 2000'), 'middle noise dropped')
  assert.match(errOut, /kept \d+ of \d+ lines/, 'errors marker explains what was kept')

  // T8 errors mode fallback: a log that is almost entirely errors — errors-only
  // would be (nearly) the whole thing, bigger than head-tail, so fall back.
  const allErr = Array.from({ length: 3000 }, (_, i) => `ERROR thing ${i}`).join('\n')
  const fb = capBashText(allErr, 4000, '/tmp/f.txt', { mode: 'errors' })
  assert.ok(fb.length < 4300, `fell back to head-tail (${fb.length})`)
  assert.match(fb, /cut \d+ chars from the middle/, 'head-tail marker when falling back')

  // T8: custom patterns override the default error-line match. The middle
  // error line is no longer matched (and is not in the tail), so it is dropped.
  const custom = capBashText(errLog, 4000, '/tmp/c.txt', { mode: 'errors', patterns: /WATERMARK/i })
  assert.ok(custom !== undefined)
  assert.ok(!custom.includes('FATAL: crash at step 3'), 'unmatched middle line dropped under custom pattern')
  assert.ok(custom.includes('line tail2'), 'tail still kept under custom pattern')

  // Default pattern is case-insensitive and exported for reuse.
  assert.equal(BASH_ERROR_LINE_PATTERN.test('a fatal blow'), true, 'default matches fatal')
  assert.equal(BASH_ERROR_LINE_PATTERN.test('all good'), false, 'default skips clean lines')
  assert.equal(BASH_ERROR_TAIL_LINES, 50, 'default tail line count')
  console.log('bash cap ok (head-tail + errors)')
}

{
  const o = { threshold: 0.8, within: 0.15, step: 0.05 }
  const st = { level: -1 }
  assert.equal(nextNudge(st, 60, o), undefined, 'below band: silent')
  assert.match(nextNudge(st, 66, o), /^\[cognitex: context 66%.*compact_now/, 'nudge is labeled [cognitex:]')
  assert.equal(nextNudge(st, 68, o), undefined, 'same band: silent')
  assert.match(nextNudge(st, 71, o), /71%/, 'next step: nudge')
  assert.match(nextNudge(st, 82, o), /past the 80%/, 'past threshold says so')
  assert.equal(nextNudge(st, 30, o), undefined, 'after compaction: silent')
  assert.match(nextNudge(st, 66, o), /66%/, 're-armed after compaction')
  const b = { level: -1 }
  assert.equal(nextNudge(b, 70, o, false), undefined, 'mid-task below threshold: silent')
  assert.match(nextNudge(b, 70, o, true), /70%/, 'job boundary below threshold: nudge')
  assert.match(nextNudge(b, 81, o, false), /81%/, 'past threshold nudges anywhere')
  assert.deepEqual(snapshot({ a: { get: () => 1 }, b: 2, c: { x: 1 } }), { a: 1, b: 2, c: { x: 1 } }, 'snapshot resolves volatile refs')
  console.log('nudge ok')
}

// anchor: goal capture, file render/preserve, injection, stall tracker
{
  const {
    anchorPath, firstUserText, currentTodos, currentStep, completedCountOf,
    parseAnchorSections, renderAnchorFile, renderAnchorInjection, replaceAnchorSection,
    writeAnchorFile, readAnchorFile, createStallTracker,
    SEC_GOAL, SEC_WHY, SEC_SUCCESS, SEC_CURRENT, SEC_DECISIONS,
  } = await import('./anchor.js')

  const userMsg = (text, source) => ({
    type: 'user/message',
    data: { message: { role: 'user', content: [{ type: 'text', text }], ...(source ? { source } : {}) } },
  })

  // firstUserText: skips harness-injected baselines, returns the human's message.
  {
    const session = makeLiveSession([
      userMsg('<baseline> injected instructions</baseline>', { kind: 'agent-instructions', baseline: true }),
      userMsg('research how to optimize small models'),
      userMsg('a later follow-up'),
    ])
    assert.equal(firstUserText(session), 'research how to optimize small models', 'first human message wins over baseline')
    const syntheticOnly = makeLiveSession([
      userMsg('injected', { kind: 'agent-instructions' }),
      userMsg('nudge text', { kind: 'repeat-tool-reminder' }),
    ])
    assert.equal(firstUserText(syntheticOnly), 'injected', 'falls back to first when all synthetic')
    assert.equal(firstUserText(makeLiveSession([])), null, 'empty session -> null')
  }

  // currentTodos: last-write-wins; currentStep prefers in_progress.
  {
    const session = makeLiveSession([
      { type: 'todo/write', data: { todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'pending' }] } },
      { type: 'todo/write', data: { todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }, { content: 'c', status: 'pending' }] } },
    ])
    const todos = currentTodos(session)
    assert.equal(completedCountOf(todos), 1)
    assert.equal(currentStep(todos).content, 'b', 'in_progress preferred')
    assert.equal(currentTodos(makeLiveSession([])), null, 'no todos -> null')
  }

  // renderAnchorFile: first write scaffolds; second write preserves user text, goal never changes.
  {
    const todos = [
      { content: 'research', status: 'completed' },
      { content: 'build anchor', status: 'in_progress' },
      { content: 'wire it in', status: 'pending' },
    ]
    const first = renderAnchorFile({ existing: null, goalText: 'build me a goal anchor', todos, step: 12, now: 0, percentUsed: 40 })
    assert.ok(first.includes('build me a goal anchor'), 'goal verbatim')
    assert.ok(first.includes(SEC_WHY) && first.includes('_(model: fill in'), 'why template present')
    assert.ok(first.includes('- **build anchor** *(in progress)*'), 'current step rendered')
    assert.ok(first.includes('- wire it in'), 'derived success lists pending todos')
    assert.ok(!first.includes('- research'), 'completed todos not in success criteria')

    // User edited Why + decisions; goal must stay verbatim.
    const edited = first
      .replace('_(model: fill in one or two sentences at the first safe point — what outcome this serves and what "done" looks like. The user can edit this.)_',
        'agents keep losing the goal on long tasks; this is the safety net')
      .replace('- _(none recorded)_', '- use ~/.dsh/anchors, not workspace')
    const second = renderAnchorFile({ existing: edited, goalText: 'build me a goal anchor', todos, step: 30, now: 1, percentUsed: 60 })
    assert.ok(second.includes('agents keep losing the goal'), 'user Why preserved')
    assert.ok(second.includes('- use ~/.dsh/anchors, not workspace'), 'decisions preserved')
    assert.ok(second.includes('build me a goal anchor'), 'goal unchanged on re-render')
    assert.ok(second.includes('step 30'), 'updated line regenerated')

    // Goal truncation for very long first messages.
    const long = renderAnchorFile({ existing: null, goalText: 'x'.repeat(5000), todos: [], step: 1, now: 0 })
    assert.ok(long.includes('[truncated]'), 'long goal truncated')
  }

  // 2026-12-27 review regressions: non-canonical sections survive re-render,
  // and a checkpoint-phrase Goal is only healed when a replacement exists.
  {
    const todos = [{ content: 'a', status: 'in_progress' }]
    // A Goal body carrying its own `## ` headings re-parses into extra
    // sections; they must survive every re-render (was: silently dropped).
    const first = renderAnchorFile({ existing: null, goalText: 'do the thing\n\n## Background\nthe thing matters', todos, step: 1, now: 0 })
    assert.ok(first.includes('## Background'), 'extra section written')
    const second = renderAnchorFile({ existing: first, goalText: 'do the thing', todos, step: 2, now: 1 })
    assert.ok(second.includes('the thing matters'), 'extra section survives re-render')
    // A hand-edited custom section survives too.
    const edited = `${first}\n## Notes\nuser note stays\n`
    const third = renderAnchorFile({ existing: edited, goalText: 'do the thing', todos, step: 3, now: 2 })
    assert.ok(third.includes('user note stays'), 'custom section survives re-render')
    // replaceAnchorSection keeps non-canonical sections as well.
    const replaced = replaceAnchorSection(third, SEC_WHY, 'new why')
    assert.ok(replaced.ok && replaced.text.includes('user note stays'), 'replaceAnchorSection keeps extra sections')
    // Self-heal must not erase the goal when no replacement text exists.
    const checkpointGoal = renderAnchorFile({ existing: null, goalText: 'This is an automatically generated checkpoint of earlier work', todos, step: 1, now: 0 })
    const healed = renderAnchorFile({ existing: checkpointGoal, goalText: null, todos, step: 2, now: 1 })
    assert.ok(!healed.includes('_(unavailable)_'), 'checkpoint goal kept when no replacement exists')
    const recaptured = renderAnchorFile({ existing: checkpointGoal, goalText: 'the real goal', todos, step: 2, now: 1 })
    assert.ok(recaptured.includes('the real goal'), 'checkpoint goal re-captured when replacement exists')
    assert.ok(!recaptured.includes('automatically generated checkpoint'), 'checkpoint text gone after re-capture')
  }

  // parseAnchorSections round-trips through render.
  {
    const text = renderAnchorFile({ existing: null, goalText: 'g', todos: null, step: 1, now: 0 })
    const { sections } = parseAnchorSections(text)
    assert.ok(sections.some(s => s.name === SEC_GOAL), 'goal section parsed back')
    assert.ok(sections.some(s => s.name === SEC_DECISIONS), 'decisions section parsed back')
  }

  // renderAnchorInjection: three modes, all short, all carry the goal.
  {
    const file = renderAnchorFile({ existing: null, goalText: 'fix the login bug in myapp', todos: [{ content: 'fix login', status: 'in_progress' }], step: 5, now: 0 })
    const comp = renderAnchorInjection(file, { mode: 'compaction' })
    assert.ok(comp.includes('fix the login bug in myapp'), 'compaction injection carries goal')
    assert.ok(comp.includes('compacted'), 'compaction mode labeled')
    const per = renderAnchorInjection(file, { mode: 'periodic' })
    assert.ok(per.includes('fix the login bug in myapp'), 'periodic injection carries goal')
    const stall = renderAnchorInjection(file, { mode: 'stall', stalledSteps: 9, completed: 2 })
    assert.ok(stall.includes('No plan progress for 9 steps'), 'stall injection says why')
    assert.ok(stall.includes('Do not repeat failed actions'), 'stall injection warns')
    for (const text of [comp, per, stall]) assert.ok(text.length < 800, `injection stays short (${text.length})`)
    assert.ok(renderAnchorInjection(null, { mode: 'periodic' }).includes('(see anchor file)'), 'missing file degrades gracefully')
    // Attribution: every mode must say the notice is harness-injected, not the
    // user — otherwise weak models misread it as "the user resent the message".
    for (const [mode, text] of [['compaction', comp], ['periodic', per], ['stall', stall]]) {
      assert.ok(text.startsWith('[task anchor — harness-injected system notice; NOT sent by the user]'), `${mode} injection opens with the system-notice framing`)
      assert.ok(text.includes('NOT sent by the user'), `${mode} injection attributes itself`)
    }
  }

  // createStallTracker: trips after N frozen steps, resets on progress.
  {
    const t = createStallTracker({ stallSteps: 3 })
    t.observe(0, 1)
    assert.equal(t.observe(0, 2), false, 'not yet tripped')
    assert.equal(t.observe(0, 3), false, 'not yet tripped')
    assert.equal(t.observe(0, 4), true, 'trips at stallSteps')
    assert.equal(t.observe(0, 5), true, 'stays tripped')
    assert.equal(t.observe(1, 6), false, 'progress resets')
    assert.equal(t.observe(1, 7), false, 'rearmed')
    assert.equal(t.observe(1, 9), true, 'trips again after reset')
  }

  // File round-trip in a temp dir.
  {
    const { mkdtempSync } = await import('node:fs')
    const dir = mkdtempSync(join(tmpdir(), 'anchor-test-'))
    const path = anchorPath(dir, 'sess-abc_123')
    assert.ok(path.endsWith('sess-abc_123.md'), 'sanitized filename')
    assert.equal(readAnchorFile(path), null, 'missing file -> null')
    assert.equal(writeAnchorFile(path, '# Task anchor\n\n## Goal\n\ngo\n'), true, 'write ok (mkdir -p)')
    assert.equal(readAnchorFile(path), '# Task anchor\n\n## Goal\n\ngo\n', 'read round-trips')
    rmSync(dir, { recursive: true, force: true })
  }
  console.log('anchor ok')
}

// loop-guard v2: near-dups, warn->deny escalation, alternation, error-blind
{
  const { createLoopGuard, normalizeValue, alternatingTailLen } = await import('./loop-guard.js')

  // normalizeValue: trailing punctuation/whitespace and ./ collapse; interior && preserved.
  assert.equal(normalizeValue('git status;  '), 'git status', 'trailing ; and spaces collapse')
  assert.equal(normalizeValue('./src/x.js'), 'src/x.js', 'leading ./ collapses')
  assert.equal(normalizeValue('a && b'), 'a && b', 'interior && is a real command change, kept')
  assert.deepEqual(normalizeValue({ b: 1, a: ' x ' }), { a: 'x', b: 1 }, 'objects: key order + string trim')

  // alternatingTailLen: pure period-2 detection.
  assert.equal(alternatingTailLen(['A', 'B', 'A', 'B']), 4)
  assert.equal(alternatingTailLen(['A', 'A', 'B', 'A', 'B']), 4)
  assert.equal(alternatingTailLen(['A', 'B', 'C']), 0)
  assert.equal(alternatingTailLen(['A', 'B']), 0, 'too short')

  // Exact repeats: allow, warn, deny.
  {
    const g = createLoopGuard()
    const r = [g.observe('bash', { command: 'git status' }), g.observe('bash', { command: 'git status' }), g.observe('bash', { command: 'git status' })]
    assert.deepEqual(r.map(x => x.action), ['allow', 'warn', 'deny'], 'allow/warn/deny ladder')
    assert.equal(r[2].detector, 'exact')
  }

  // Near-dups: trivial drift still escalates (v1 missed this).
  {
    const g = createLoopGuard()
    const r = [g.observe('bash', { command: 'git status' }), g.observe('bash', { command: 'git status;' }), g.observe('bash', { command: 'git  status' })]
    assert.deepEqual(r.map(x => x.action), ['allow', 'warn', 'deny'], 'normalized drift escalates')
    assert.equal(r[1].detector, 'near')
  }

  // Error-blind: a call that keeps failing gets denied, not retried.
  {
    const g = createLoopGuard()
    for (let i = 0; i < 3; i += 1) { g.observe('bash', { command: 'npm test' }); g.reportResult('bash', { command: 'npm test' }, true) }
    const r = g.observe('bash', { command: 'npm test' })
    assert.equal(r.action, 'deny', 'stable failure blocked')
    assert.equal(r.detector, 'error-blind')
    // A successful call resets its failure streak (strike thresholds raised so
    // only the error-blind path can fire; errorRepeats stays 3).
    const g2 = createLoopGuard({ warnOn: 10, denyOn: 10 })
    g2.observe('bash', { command: 'x' }); g2.reportResult('bash', { command: 'x' }, true)
    g2.observe('bash', { command: 'x' }); g2.reportResult('bash', { command: 'x' }, true)
    g2.observe('bash', { command: 'x' }); g2.reportResult('bash', { command: 'x' }, false) // streak reset
    g2.observe('bash', { command: 'x' }); g2.reportResult('bash', { command: 'x' }, true)
    g2.observe('bash', { command: 'x' }); g2.reportResult('bash', { command: 'x' }, true)
    assert.equal(g2.observe('bash', { command: 'x' }).action, 'allow', 'streak reset by success prevents error-blind deny')
  }

  // Alternation: A-B-A-B read-only run warns (never denies).
  {
    const g = createLoopGuard()
    const r = ['grepX', 'grepY', 'grepX', 'grepY'].map(c => g.observe('grep', { q: c }))
    assert.deepEqual(r.map(x => x.action), ['allow', 'allow', 'warn', 'warn'], 'alternation warns from the 4-tail')
    assert.equal(r[3].detector, 'alternation')
  }

  // Mutating calls reset the guard (state changed).
  {
    const g = createLoopGuard()
    g.observe('bash', { command: 'git status' })
    g.observe('bash', { command: 'git status' })
    g.observe('write', { file_path: 'x' })
    assert.equal(g.observe('bash', { command: 'git status' }).action, 'allow', 'mutation cleared the streak')
  }

  // Reset on fresh user message (via the exported reset).
  {
    const g = createLoopGuard()
    g.observe('bash', { command: 'git status' })
    g.observe('bash', { command: 'git status' })
    g.reset()
    assert.equal(g.observe('bash', { command: 'git status' }).action, 'allow', 'reset clears')
  }
  console.log('loop-guard ok')
}

// anchor fixes: checkpoint preamble is never the goal; re-render never stacks headings
{
  const { firstUserText, renderAnchorFile, parseAnchorSections, SEC_GOAL } = await import('./anchor.js')
  const um = (text, source) => ({
    type: 'user/message',
    data: { message: { role: 'user', content: [{ type: 'text', text }], ...(source ? { source } : {}) } },
  })
  const mk = msgs => ({ surface: { nodes: msgs.map((_, i) => i) }, eventAt: s => msgs[s], deriveEventMessage: e => e.data.message })
  const ckpt = 'This is an automatically generated checkpoint condensing an earlier span.'
  assert.equal(firstUserText(mk([um(ckpt), um('the real goal')])), 'the real goal', 'checkpoint skipped, real goal wins')
  assert.equal(firstUserText(mk([um(ckpt)])), null, 'checkpoint-only session -> null, never the goal')

  // Re-rendering must not stack "# Task anchor" headings.
  const todos = [{ content: 'a', status: 'in_progress' }]
  const r1 = renderAnchorFile({ existing: null, goalText: 'g', todos, step: 1, now: 0 })
  const r2 = renderAnchorFile({ existing: r1, goalText: null, todos, step: 2, now: 1 })
  const r3 = renderAnchorFile({ existing: r2, goalText: null, todos, step: 3, now: 2 })
  for (const [i, r] of [r1, r2, r3].entries()) {
    const headings = (r.match(/^# Task anchor$/gm) ?? []).length
    assert.equal(headings, 1, `render ${i + 1}: exactly one heading`)
  }
  assert.ok(r3.includes('g'), 'goal survives re-renders')
  assert.ok(parseAnchorSections(r3).sections.some(s => s.name === SEC_GOAL), 'sections still parse')
  console.log('anchor fixes ok')
}

// anchor: all harness-injected source kinds are skipped when finding the goal
{
  const { firstUserText } = await import('./anchor.js')
  const um = (text, source) => ({
    type: 'user/message',
    data: { message: { role: 'user', content: [{ type: 'text', text }], ...(source ? { source } : {}) } },
  })
  const mk = msgs => ({ surface: { nodes: msgs.map((_, i) => i) }, eventAt: s => msgs[s], deriveEventMessage: e => e.data.message })
  for (const kind of ['time-context', 'session-reference', 'tmux-context', 'agent-instructions', 'repeat-tool-reminder']) {
    const s = mk([um(`injected ${kind} noise`, { kind }), um('the real user goal')])
    assert.equal(firstUserText(s), 'the real user goal', `${kind} is skipped`)
  }
  console.log('anchor synthetic-source skip ok')
}

// mask: structural detection via message.source, not just text pattern
{
  const { isMaskedMessage, MASK_SOURCE } = await import('./mask.js')
  // A message carrying the cognitex source is masked even with NO marker text
  // (e.g. a model quoting an old marker would false-positive on text alone).
  assert.ok(isMaskedMessage({ source: MASK_SOURCE, content: [{ type: 'text', text: 'real content' }] }), 'source => masked')
  // Text alone is forgeable: no event/source link => not masked (B2/S4).
  assert.ok(!isMaskedMessage({ content: [{ type: 'text', text: '[cognitex: older tool output hidden (5k chars). Call recall_output with id "12" to get the full original back.]' }] }), 'text marker alone => NOT masked')
  // A plain message is not masked.
  assert.ok(!isMaskedMessage({ content: [{ type: 'text', text: 'just some output' }] }), 'plain => not masked')
  console.log('mask structural detection ok')
}

// reads: configurable read/write tool names (read cap no longer assumes 'read')
{
  const { isReadToolName, isWriteToolName, DEFAULT_READ_TOOLS } = await import('./reads.js')
  assert.ok(isReadToolName('read'), 'default read matches')
  assert.ok(isReadToolName('Read'), 'case-insensitive')
  assert.ok(!isReadToolName('write'), 'write is not read')
  assert.ok(isReadToolName('read_file', ['read_file']), 'custom name matches')
  assert.ok(!isReadToolName('read_file'), 'custom name not in default list')
  assert.ok(isWriteToolName('write') && !isWriteToolName('read'), 'write matcher')
  assert.deepEqual(DEFAULT_READ_TOOLS, ['read'], 'default is dsh read')
  console.log('reads tool-name config ok')
}

// goal-anchor research gaps: summary hint cross-references the anchor; auto compaction lists live recall ids
assert.ok(DEFAULT_SUMMARY_HINTS.includes('[task anchor]'))
{
  const file = '# Task anchor\n\n## Goal (verbatim — do not paraphrase)\nShip the thing\n'
  assert.ok(compactionAnchorText(file, ['4', '9']).includes('Recall ids still available via recall_output (oldest first): 4, 9.'))
  assert.ok(!compactionAnchorText(file, []).includes('recall_output'))
}
console.log('anchor research-gap tests ok')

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

// packaging: every locally-imported module must be listed in package.json
// files[] — the npm tarball has to be loadable. anchor.js / loop-guard.js /
// terse-summary.js were once missing from files[] (index.js imports them):
// a published package that throws ERR_MODULE_NOT_FOUND on first import.
{
  const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
  const shipped = new Set(pkg.files)
  const seen = new Set()
  const missing = []
  const walk = file => {
    if (seen.has(file)) return
    seen.add(file)
    const src = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8')
    for (const m of src.matchAll(/from\s+'(\.\/[^']+)'/g)) {
      const dep = m[1].slice(2)
      if (!shipped.has(dep)) missing.push(`${dep} (imported by ${file})`)
      walk(dep)
    }
  }
  walk('index.js')
  walk('client.js')
  assert.deepEqual(missing, [], `files[] must cover the import closure: ${missing.join(', ')}`)
  console.log('packaging: import closure covered by files[] ok')
}

// anchor: a checkpoint is recognized structurally (source kind), not only by
// its text framing; and an explicitly human `user` source wins the allowlist.
{
  const { firstUserText } = await import('./anchor.js')
  const um = (text, source) => ({
    type: 'user/message',
    data: { message: { role: 'user', content: [{ type: 'text', text }], ...(source ? { source } : {}) } },
  })
  const mk = msgs => ({ surface: { nodes: msgs.map((_, i) => i) }, eventAt: s => msgs[s], deriveEventMessage: e => e.data.message })
  const ckpt = um('condensed span from earlier', { kind: 'compact-checkpoint', compactionId: 'c1' })
  assert.equal(firstUserText(mk([ckpt, um('the real goal')])), 'the real goal', 'compact-checkpoint kind skipped structurally (no text framing)')
  assert.equal(firstUserText(mk([ckpt])), null, 'checkpoint-only session -> null, never the goal')
  const mixed = mk([um('unlabeled first', {}), um('explicitly human', { kind: 'user' })])
  assert.equal(firstUserText(mixed), 'explicitly human', 'user-kind allowlist beats an earlier unlabeled message')
  const syntheticThenHuman = mk([um('noise', { kind: 'time-context' }), um('the goal', { kind: 'user' })])
  assert.equal(firstUserText(syntheticThenHuman), 'the goal', 'user-kind beats synthetic baselines')
  console.log('anchor checkpoint-kind + user-allowlist ok')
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

// loop-guard: the deny message mentions the A-B-A-B run as soon as it is
// alternationMin long, not only at 6+ (a 4-5 run hitting the strike deny is
// exactly when the model needs the "you are cycling" steer).
{
  const { createLoopGuard } = await import('./loop-guard.js')
  const g = createLoopGuard()
  let res
  for (const call of [['grep', { pattern: 'alpha' }], ['grep', { pattern: 'beta' }], ['grep', { pattern: 'alpha' }], ['grep', { pattern: 'beta' }], ['grep', { pattern: 'alpha' }]]) {
    res = g.observe(call[0], call[1])
  }
  assert.equal(res.action, 'deny', 'fifth call denied (alpha ran 3x)')
  assert.ok(res.reason.includes('cycling between two actions'), 'deny mentions the 5-long alternation')
  const g2 = createLoopGuard()
  let res2
  for (let i = 0; i < 3; i += 1) res2 = g2.observe('bash', { command: 'ls' })
  assert.equal(res2.action, 'deny', 'exact repeat denied')
  assert.ok(!res2.reason.includes('cycling'), 'no alternation mention for exact repeats')
  console.log('loop-guard alternation deny ok')
}

// canary: the deprecated agent/request hook dying silently (dsh does not error
// on listeners for removed events) must produce ONE warning, not silence.
{
  const { createCapCanary } = await import('./index.js')
  let warnings = 0
  const canary = createCapCanary({ threshold: 3, warn: () => { warnings += 1 } })
  canary.noteStep(); canary.noteStep()
  assert.equal(canary.check(), false, 'below threshold: silent')
  canary.noteStep()
  assert.equal(canary.check(), true, 'threshold reached with zero fires: warns')
  assert.equal(warnings, 1)
  assert.equal(canary.check(), false, 'warns only once')
  const healthy = createCapCanary({ threshold: 3, warn: () => { warnings += 1 } })
  for (let i = 0; i < 10; i += 1) { healthy.noteStep(); healthy.noteFire() }
  assert.equal(healthy.check(), false, 'hook firing: never warns')
  assert.equal(warnings, 1, 'no extra warning')
  console.log('cap canary ok')
}

// Operator notices: warn()-class events also queue a labeled chat block so
// the operator sees them (2026-12-26 INVISIBLE-OUTPUTS fix).
{
  const { queueNotice, takeNotices } = await import('./index.js')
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

// pressure memo: same seq = cached state, new seq = re-read; stateOf is only
// called on cache misses.
{
  const { pressureStateOf } = await import('./index.js')
  let calls = 0
  const projections = { stateOf: (_s, key) => { calls += 1; assert.equal(key, 'contextPressure'); return { contextWindow: 1000 } } }
  const session = { id: 's1', seq: 10 }
  assert.deepEqual(pressureStateOf(projections, session), { contextWindow: 1000 }, 'first read goes through')
  assert.equal(calls, 1)
  pressureStateOf(projections, session)
  pressureStateOf(projections, session)
  assert.equal(calls, 1, 'same seq: no extra stateOf')
  session.seq = 11
  pressureStateOf(projections, session)
  assert.equal(calls, 2, 'new seq: re-reads')
  const other = { id: 's2', seq: 5 }
  pressureStateOf(projections, other)
  assert.equal(calls, 3, 'other session: independent entry')
  console.log('pressure memo ok')
}

// anchor reaping: files older than the age cap are removed, fresh ones and
// non-.md entries are untouched; a missing directory is a no-op.
{
  const { reapAnchorFiles, ANCHOR_MAX_AGE_MS } = await import('./index.js')
  const { mkdtempSync, writeFileSync, utimesSync, existsSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'cognitex-anchors-'))
  const now = Date.now()
  const old = join(dir, 'old-session.md')
  const fresh = join(dir, 'fresh-session.md')
  const subdir = join(dir, 'nested.md')
  writeFileSync(old, 'x'); writeFileSync(fresh, 'x'); writeFileSync(subdir, 'x')
  const past = new Date(now - ANCHOR_MAX_AGE_MS - 60_000)
  utimesSync(old, past, past)
  mkdirSync(join(dir, 'a-directory'), { recursive: true }) // dirs must be ignored
  assert.equal(reapAnchorFiles(dir, { now }), 1, 'one stale .md removed')
  assert.ok(!existsSync(old), 'stale anchor gone')
  assert.ok(existsSync(fresh), 'fresh anchor kept')
  assert.ok(existsSync(join(dir, 'a-directory')), 'directories untouched')
  assert.equal(reapAnchorFiles(join(dir, 'does-not-exist'), { now }), 0, 'missing dir: no-op, no throw')
  console.log('anchor reaping ok')
}

// ---- REVIEW-2026-12-16 Phase 1 regression tests ---------------------------

// B1: loop guard never counts an ignored (zero-arg) tool — context_status
// repeated after every finished step must not trip warn/deny.
{
  const { createLoopGuard } = await import('./loop-guard.js')
  const g = createLoopGuard()
  for (let i = 0; i < 10; i += 1) {
    const r = g.observe('context_status', {})
    assert.equal(r.action, 'allow', `context_status call ${i + 1}: allowed`)
    g.reportResult('context_status', {}, false)
  }
  // ...while a real repeated call still escalates.
  const g2 = createLoopGuard()
  const seq = ['bash', 'bash', 'bash'].map(() => g2.observe('grep', { pattern: 'x' }))
  assert.deepEqual(seq.map(r => r.action), ['allow', 'warn', 'deny'], 'normal escalation intact')
  // An explicit empty ignore list re-enables counting (config override wins).
  const g3 = createLoopGuard({ ignoreTools: [] })
  assert.equal(g3.observe('context_status', {}).action, 'allow')
  assert.equal(g3.observe('context_status', {}).action, 'warn')
  assert.equal(g3.observe('context_status', {}).action, 'deny')
  console.log('B1 loop-guard ignoreTools ok')
}

// B2: goalSurvivedOnSurface must not count our own anchor injections.
{
  const { goalSurvivedOnSurface } = await import('./index.js')
  const { ANCHOR_NOTICE } = await import('./anchor.js')
  const anchorMsg = text => ({
    type: 'user/message',
    data: { message: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'cognitex-anchor' } } },
  })
  const userMsg = text => ({
    type: 'user/message',
    data: { message: { role: 'user', content: [{ type: 'text', text }] } },
  })
  const onlyAnchor = makeLiveSession([
    anchorMsg(`${ANCHOR_NOTICE} Goal: review the code and find bugs. Continue...`),
  ])
  assert.equal(goalSurvivedOnSurface(onlyAnchor, 'review the code and find bugs'), false,
    'an anchor injection alone is NOT goal survival')
  const withUser = makeLiveSession([
    userMsg('please review the code and find bugs in this repo'),
    anchorMsg(`${ANCHOR_NOTICE} Goal: review the code and find bugs.`),
  ])
  assert.equal(goalSurvivedOnSurface(withUser, 'review the code and find bugs'), true,
    'a real user message still counts')
  // Periodic/stall injections ride on tool results (no source kind) — the
  // anchor-notice block must be skipped there too.
  const toolWithInjection = {
    type: 'tool/result',
    data: { message: { role: 'tool', content: [
      { type: 'text', text: 'tool output here' },
      { type: 'text', text: `${ANCHOR_NOTICE} Goal: review the code and find bugs.` },
    ] } },
  }
  const injectedTool = makeLiveSession([toolWithInjection])
  assert.equal(goalSurvivedOnSurface(injectedTool, 'review the code and find bugs'), false,
    'anchor-notice blocks on tool results are skipped')
  // A checkpoint message is the summarizer's own text: never evidence.
  const checkpoint = {
    type: 'user/message',
    data: { message: { role: 'user', content: [{ type: 'text', text: 'checkpoint: review the code and find bugs' }], source: { kind: 'compact-checkpoint' } } },
  }
  assert.equal(goalSurvivedOnSurface(makeLiveSession([checkpoint]), 'review the code and find bugs'), false,
    'checkpoint text is not evidence of survival')
  console.log('B2 goalSurvivedOnSurface skips own injections ok')
}

// B3: firstUserText never returns an anchor injection, not even as fallback.
{
  const { firstUserText } = await import('./anchor.js')
  const { ANCHOR_NOTICE } = await import('./anchor.js')
  const anchorOnly = makeLiveSession([{
    type: 'user/message',
    data: { message: { role: 'user', content: [{ type: 'text', text: `${ANCHOR_NOTICE} Goal: paraphrased goal.` }], source: { kind: 'cognitex-anchor' } } },
  }])
  assert.equal(firstUserText(anchorOnly), null, 'anchor injection alone -> null, never the goal')
  const mixed = makeLiveSession([
    { type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: `${ANCHOR_NOTICE} Goal: old injection.` }], source: { kind: 'cognitex-anchor' } } } },
    { type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: 'the real goal' }] } } },
  ])
  assert.equal(firstUserText(mixed), 'the real goal', 'real human message wins over injections')
  console.log('B3 firstUserText skips cognitex-anchor ok')
}

// B4: logCuratedMasks records hand-curated drops in the recall log.
{
  const { logCuratedMasks } = await import('./index.js')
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

// B5: busyOnModel filters the display list down to what holds KV now.
{
  const { busyOnModel } = await import('./index.js')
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

// B8: anchor writes are atomic (no .tmp left behind) and the reaper also
// reaps orphaned tmp files (B10 companion).
{
  const { writeAnchorFile, readAnchorFile } = await import('./anchor.js')
  const { reapAnchorFiles, ANCHOR_MAX_AGE_MS } = await import('./index.js')
  const dir = mkdtempSync(join(tmpdir(), 'cognitex-atomic-'))
  const path = join(dir, 'session-x.md')
  assert.equal(writeAnchorFile(path, '# Task anchor\n\n## Goal (verbatim — do not paraphrase)\nhi\n'), true)
  assert.match(readAnchorFile(path), /Task anchor/, 'write + read round-trip')
  const leftovers = readdirSync(dir).filter(f => f.includes('.tmp-'))
  assert.deepEqual(leftovers, [], 'no temp file left behind')
  // An orphaned tmp file from a crashed write is reaped like any stale file.
  const orphan = join(dir, 'session-y.md.tmp-999')
  writeFileSync(orphan, 'partial')
  const now = Date.now()
  const past = new Date(now - ANCHOR_MAX_AGE_MS - 60_000)
  utimesSync(orphan, past, past)
  assert.equal(reapAnchorFiles(dir, { now }), 1, 'stale tmp file reaped')
  assert.ok(!existsSync(orphan), 'orphan tmp gone')
  console.log('B8/B10 atomic anchor write + tmp reaping ok')
}

// B9: errorsCap survives a /g regex (no alternating-line skipping).
{
  const { capBashText } = await import('./reads.js')
  // 200 lines, half errors; maxChars small enough that the errors-mode output
  // (100 error lines + last 50) is the SMALLER cut and therefore the one
  // capBashText returns.
  const lines = []
  for (let i = 0; i < 200; i += 1) lines.push(i % 2 === 0 ? `error line ${i}` : `noise line ${i}`)
  const text = lines.join('\n')
  const out = capBashText(text, 2000, '/tmp/g.txt', { mode: 'errors', patterns: /error/gi })
  assert.ok(out !== undefined, 'capped')
  const kept = (out.match(/error line \d+/g) ?? []).length
  // All 100 error lines match the pattern; a /g regex used to skip every
  // other one (lastIndex advances between .test() calls).
  assert.equal(kept, 100, `all error lines kept, got ${kept}`)
  console.log('B9 errorsCap /g-regex ok')
}

// B11: liveRecallIds ignores prose quotes of the recall phrase.
{
  const { liveRecallIds } = await import('./mask.js')
  const { MASK_TAG, RECALL_HINT } = await import('./mask.js')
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

// ---- REVIEW-2026-12-16 Phase 2 regression tests ---------------------------

// W10: terse-summary canary — warns once when compaction requests flow but
// none matched the marker; stays quiet while some match.
{
  const { createTerseCanary } = await import('./terse-summary.js')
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
  const { installTerseSummarizer, terseCanaryState, CORE_INSTRUCTION_MARKER } = await import('./terse-summary.js')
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

// W13: the guard registry survives a remount (same registry, new ctx) —
// strikes accumulated before a settings change still deny after it.
{
  const { createGuardRegistry, apply } = await import('./loop-guard.js')
  const fakeCtx = () => {
    const handlers = {}
    return {
      on(event, fn) { (handlers[event] ??= []).push(fn) },
      async pre(agent, name, args) {
        let decision
        for (const h of handlers['tools/pre-execute'] ?? []) {
          decision = await h({ agent, name, arguments: args }, async () => ({ kind: 'accept' }))
        }
        return decision
      },
    }
  }
  const registry = createGuardRegistry()
  const agent = {}
  const opts = { warnOn: 2, denyOn: 3, errorRepeats: 3, window: 15, alternationMin: 4 }
  const ctxA = fakeCtx()
  apply(ctxA, opts, registry)
  await ctxA.pre(agent, 'grep', { pattern: 'x' }) // strike 1
  await ctxA.pre(agent, 'grep', { pattern: 'x' }) // strike 2 (warn)
  // Settings remount: new plugin body (new ctx), SAME module registry.
  const ctxB = fakeCtx()
  apply(ctxB, opts, registry)
  const decision = await ctxB.pre(agent, 'grep', { pattern: 'x' }) // strike 3
  assert.equal(decision?.kind, 'deny', 'deny survives the remount (W13)')
  // A CONFIG change recreates guards: fresh strikes under the new policy.
  const ctxC = fakeCtx()
  apply(ctxC, { ...opts, warnOn: 9, denyOn: 9 }, registry)
  const after = await ctxC.pre(agent, 'grep', { pattern: 'x' })
  assert.notEqual(after?.kind, 'deny', 'config change resets guard state')
  console.log('W13 guard registry survives remount ok')
}

// W11: a successful call to a tool soft-clears that tool's dead keys (and
// failure tallies); other tools' dead keys stay dead.
{
  const { createLoopGuard } = await import('./loop-guard.js')
  const g = createLoopGuard({ errorRepeats: 2 })
  const deadCall = { command: 'cat missing.txt' }
  g.observe('bash', deadCall); g.reportResult('bash', deadCall, true)
  g.observe('bash', deadCall); g.reportResult('bash', deadCall, true)
  assert.equal(g.observe('bash', deadCall).action, 'deny', 'dead after 2 failures')
  // The environment gets fixed by a DIFFERENT, successful bash call...
  g.observe('bash', { command: 'mkdir foo' }); g.reportResult('bash', { command: 'mkdir foo' }, false)
  assert.notEqual(g.observe('bash', deadCall).action, 'deny', 'soft clear: same-tool success frees the dead key')
  // ...but another tool's dead key stays dead.
  const g2 = createLoopGuard({ errorRepeats: 2 })
  const deadGrep = { pattern: 'nope' }
  g2.observe('grep', deadGrep); g2.reportResult('grep', deadGrep, true)
  g2.observe('grep', deadGrep); g2.reportResult('grep', deadGrep, true)
  g2.observe('bash', { command: 'ok' }); g2.reportResult('bash', { command: 'ok' }, false)
  assert.equal(g2.observe('grep', deadGrep).action, 'deny', 'other tool dead keys unaffected')
  console.log('W11 soft dead-clear ok')
}

// loop-guard apply() wiring (2026-12-27 review): the pure-core tests above
// never exercise the hook layer — warn-append on post-execute, the failure
// tally driven by result.isError, containment of a throwing listener, and
// the pre-step reset on a fresh user message.
{
  const { createGuardRegistry, apply } = await import('./loop-guard.js')
  const fakeCtx = () => {
    const handlers = {}
    // Mirrors cordis's waterfall. Listener arity is per event: pre-execute /
    // pre-step listeners are (payload, next); post-execute is (exec, result,
    // next). `next` must ALWAYS be a function or the guard's `await next()`
    // throws into its own catch. A throwing listener is contained and skipped.
    const run = async (list, args, fallback) => {
      let decision
      for (const h of list ?? []) {
        try {
          decision = await h(...args, async () => fallback)
        } catch { /* dispatcher containment */ }
      }
      return decision ?? fallback
    }
    return {
      on(event, fn) { (handlers[event] ??= []).push(fn) },
      pre: exec => run(handlers['tools/pre-execute'], [exec], { kind: 'accept' }),
      post: (exec, result) => run(handlers['tools/post-execute'], [exec, result], { kind: 'accept', content: result?.content }),
      step: payload => run(handlers['agent/pre-step'], [payload], { kind: 'enter', messages: payload.messages }),
    }
  }
  const registry = createGuardRegistry()
  const agent = {}
  const opts = { warnOn: 2, denyOn: 3, errorRepeats: 2, window: 15, alternationMin: 4 }
  const ctx = fakeCtx()
  apply(ctx, opts, registry)
  const call = (name, args) => ({ agent, name, arguments: args })

  // Warn rung: the 2nd identical call is allowed but carries the steer note.
  const first = await ctx.pre(call('grep', { pattern: 'x' }))
  assert.equal(first.kind, 'accept', '1st call allowed')
  const second = await ctx.pre(call('grep', { pattern: 'x' }))
  assert.equal(second.kind, 'accept', '2nd call allowed (warn rung)')
  const post = await ctx.post(call('grep', { pattern: 'x' }), { content: [{ type: 'text', text: 'out' }], isError: false })
  assert.ok(post.content.at(-1).text.startsWith('cognitex loop-guard note:'), 'warn note appended to the result')
  // Third call denies through pre-execute.
  const third = await ctx.pre(call('grep', { pattern: 'x' }))
  assert.equal(third.kind, 'deny', '3rd identical call denied')
  assert.ok(third.reason.startsWith('cognitex loop-guard:'), 'deny reason labeled')

  // Failure tally: a call failing errorRepeats× becomes dead (denied even
  // though it is not a repeat of a successful call in the window).
  const flaky = call('bash', { command: 'cat missing.txt' })
  await ctx.pre(flaky)
  await ctx.post(flaky, { content: [], isError: true })
  await ctx.pre(flaky)
  await ctx.post(flaky, { content: [], isError: true })
  const deadCall = await ctx.pre(flaky)
  assert.equal(deadCall.kind, 'deny', 'error-blind deny after repeated failures')
  assert.ok(deadCall.reason.includes('failed 2 times'), 'deny reason names the failure count')

  // Containment: a throwing pre-execute listener must not break the turn.
  const badCtx = fakeCtx()
  badCtx.on('tools/pre-execute', async () => { throw new Error('boom') })
  apply(badCtx, opts, createGuardRegistry())
  const through = await badCtx.pre(call('grep', { pattern: 'y' }))
  assert.equal(through.kind, 'accept', 'throwing listener does not break the call')

  // Pre-step reset: a fresh user message clears strikes.
  const userStep = await ctx.step({ agent, messages: [{ source: { kind: 'user' } }] })
  assert.equal(userStep.kind, 'enter', 'pre-step passes through')
  const afterReset = await ctx.pre(call('grep', { pattern: 'x' }))
  assert.equal(afterReset.kind, 'accept', 'user message resets the strikes')
  // A checkpoint message does NOT reset (it is not new user intent).
  await ctx.pre(call('grep', { pattern: 'x' }))
  await ctx.pre(call('grep', { pattern: 'x' }))
  await ctx.step({ agent, messages: [{ source: { kind: 'compact-checkpoint' } }] })
  const stillHot = await ctx.pre(call('grep', { pattern: 'x' }))
  assert.equal(stillHot.kind, 'deny', 'checkpoint message does not reset strikes')
  console.log('loop-guard apply() wiring ok')
}

// F2: recall-log snapshot round-trips; corrupt/wrong-shape files start fresh.
{
  const { loadRecallLogSnapshot, saveRecallLogSnapshot } = await import('./adaptive.js')
  const dir = mkdtempSync(join(tmpdir(), 'cognitex-snap-'))
  const path = join(dir, 'recall-log.json')
  const entries = [
    { seq: 5, name: 'bash', count: 2, masked: true },
    { seq: 7, name: 'read', count: 0, masked: true, session: 'sess-A' },
  ]
  assert.equal(saveRecallLogSnapshot(entries, path), true, 'save ok')
  assert.deepEqual(loadRecallLogSnapshot(path), entries, 'round-trip')
  // 2026-12-27 review: the session binding survives the round-trip; a binding
  // of the wrong type is dropped (legacy rows stay unbound and keep counting).
  rmSync(path) // saves merge with the file now; start from a clean one
  assert.equal(saveRecallLogSnapshot([{ seq: 8, name: 'read', count: 0, masked: true, session: 42 }], path), true)
  assert.deepEqual(loadRecallLogSnapshot(path)[0].session, undefined, 'non-string session binding dropped')
  assert.deepEqual(readdirSync(dir).filter(f => f.includes('.tmp-')), [], 'no tmp left behind')
  // Entries without a name are skipped on save (policy needs the class).
  rmSync(path)
  assert.equal(saveRecallLogSnapshot([{ seq: 1, count: 0 }], path), true)
  assert.deepEqual(loadRecallLogSnapshot(path), [], 'nameless entries dropped')
  writeFileSync(path, '{not json')
  assert.deepEqual(loadRecallLogSnapshot(path), [], 'corrupt file -> fresh start')
  writeFileSync(path, JSON.stringify({ version: 2, entries }))
  assert.deepEqual(loadRecallLogSnapshot(path), [], 'wrong version -> fresh start')
  writeFileSync(path, JSON.stringify({ version: 1, entries: [{ seq: 'x' }, null, { seq: 9, name: 'bash', count: -3, masked: true }] }))
  assert.deepEqual(loadRecallLogSnapshot(path), [{ seq: 9, name: 'bash', count: 0, masked: true }], 'bad rows skipped, count clamped')
  console.log('F2 recall-log snapshot ok')
}

// maskingFromStats (used for the merge path) agrees with adaptiveMasking.
{
  const { adaptiveMasking, maskingFromStats, recallClassStats } = await import('./adaptive.js')
  const entries = [
    { name: 'bash', count: 0, masked: true },
    { name: 'bash', count: 0, masked: true },
    { name: 'bash', count: 0, masked: true },
    { name: 'read', count: 3, masked: true },
    { name: 'read', count: 0, masked: true },
    { name: 'read', count: 0, masked: true },
  ]
  assert.deepEqual(maskingFromStats(recallClassStats(entries)), adaptiveMasking(entries), 'stats path == entries path')
  console.log('maskingFromStats equivalence ok')
}

// ---- REVIEW-2026-12-16 Phase 3 regression tests ---------------------------

// F3: latestSummaryText finds the <compacted-summary> frame; checkSurvival
// reports goal loss and lost recall ids.
{
  const { latestSummaryText, checkSurvival } = await import('./index.js')
  const summarySession = makeLiveSession([
    { type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: 'checkpoint:\n\n<compacted-summary>\nGoal kept here. id "7" still matters.\n</compacted-summary>' }] } } },
  ])
  const text = latestSummaryText(summarySession)
  assert.match(text, /Goal kept here/, 'summary frame extracted')
  assert.ok(!text.includes('<compacted-summary>'), 'frame markers stripped')

  // Goal survived + id present -> ok.
  const okSession = makeLiveSession([
    { type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: 'fix the login bug in auth.ts' }] } } },
    { type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: '<compacted-summary>\nthe user wants to fix the login bug in auth.ts; recall id "7"\n</compacted-summary>' }], source: { kind: 'compact-checkpoint' } } } },
  ])
  const ok = checkSurvival({ session: okSession, fragment: 'fix the login bug', liveIds: ['7'] })
  assert.deepEqual(ok, { ok: true, goalLost: false, idsLost: [] }, 'goal + id survived')

  // Goal paraphrased away + id missing -> both flagged. The surface here is
  // POST-compaction: only the checkpoint remains (the original user message
  // was shadowed away), so the fragment genuinely exists nowhere.
  const lostSession = makeLiveSession([
    { type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: '<compacted-summary>\nworking on some authentication issue\n</compacted-summary>' }], source: { kind: 'compact-checkpoint' } } } },
  ])
  const lost = checkSurvival({ session: lostSession, fragment: 'fix the login bug', liveIds: ['7', '9'] })
  assert.equal(lost.ok, false)
  assert.equal(lost.goalLost, true, 'paraphrased goal flagged')
  assert.deepEqual(lost.idsLost, ['7', '9'], 'both recall ids flagged as lost from the summary')

  // No fragment recorded -> goal check skipped (nothing to verify).
  const noFragment = checkSurvival({ session: lostSession, fragment: null, liveIds: [] })
  assert.equal(noFragment.ok, true, 'no fragment: nothing to lose')
  // Injected survivedFn (test seam) — a distinctive fragment, not a substring
  // that could collide with the summary text.
  const forced = checkSurvival({ session: lostSession, fragment: 'paraphrased-away-goal', liveIds: [] }, () => false)
  assert.equal(forced.goalLost, true, 'injected fn wired')

  // OR-branch fix (review): the summary ALONE carrying the goal counts as
  // survived — goalSurvivedOnSurface skips compact-checkpoint by design (B2),
  // so the old check alone would report "lost" for a perfect summary whose
  // shadowing removed the only other copy of the goal.
  const summaryOnly = makeLiveSession([
    { type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: '<compacted-summary>\nthe user wants to fix the login bug in auth.ts\n</compacted-summary>' }], source: { kind: 'compact-checkpoint' } } } },
  ])
  const onlySummary = checkSurvival({ session: summaryOnly, fragment: 'fix the login bug', liveIds: [] })
  assert.equal(onlySummary.ok, true, 'summary-only goal survival counts')
  assert.equal(onlySummary.goalLost, false)

  // No summary frame on the surface (usage-drop heuristic without a frame):
  // goal falls back to the retained-content check; the id check is skipped.
  const noSummary = makeLiveSession([
    { type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: 'fix the login bug in auth.ts' }] } } },
  ])
  const ns = checkSurvival({ session: noSummary, fragment: 'fix the login bug', liveIds: ['7'] })
  assert.equal(ns.ok, true, 'no frame: goal kept in retained content, ids unverifiable')
  assert.deepEqual(ns.idsLost, [], 'id check skipped without a summary')
  console.log('F3 survival check ok')
}

// F1: replaceAnchorSection edits one section, refuses the Goal, keeps order.
{
  const { replaceAnchorSection, renderAnchorFile, parseAnchorSections, sectionBody, SEC_GOAL, SEC_WHY, SEC_SUCCESS, SEC_DECISIONS } = await import('./anchor.js')
  const base = renderAnchorFile({ existing: null, goalText: 'the verbatim goal', todos: [{ content: 'do the thing', status: 'in_progress' }], step: 3, now: 0 })
  assert.match(base, /the verbatim goal/)
  // Goal is refused.
  const refused = replaceAnchorSection(base, SEC_GOAL, 'paraphrased')
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /verbatim/, 'goal refusal explains why')
  // Unknown section refused.
  assert.equal(replaceAnchorSection(base, 'Nonexistent', 'x').ok, false)
  // Why edit: only that section changes; order and other bodies intact.
  const edited = replaceAnchorSection(base, SEC_WHY, '- serves the user')
  assert.equal(edited.ok, true)
  assert.match(edited.text, /## Why this task exists\n- serves the user/)
  assert.match(edited.text, /## Goal \(verbatim — do not paraphrase\)\nthe verbatim goal/, 'goal untouched')
  const after = parseAnchorSections(edited.text)
  assert.equal(sectionBody(after.sections, SEC_DECISIONS), '- _(none recorded)_', 'decisions intact')
  assert.deepEqual(after.sections.map(s => s.name), [SEC_GOAL, SEC_WHY, SEC_SUCCESS, 'Current step', SEC_DECISIONS, 'Updated'], 'canonical order kept')
  // Decisions replace works too.
  const dec = replaceAnchorSection(edited.text, SEC_DECISIONS, '- chose X over Y because Z')
  assert.equal(dec.ok, true)
  assert.match(dec.text, /chose X over Y because Z/)
  console.log('F1 replaceAnchorSection ok')
}

// F4: effectiveConfig fills defaults and honors false/overrides.
{
  const { effectiveConfig } = await import('./index.js')
  const d = effectiveConfig({})
  assert.equal(d.safe, 0.65, 'safe default matches the host')
  assert.equal(d.hard, 0.85)
  assert.equal(d.after, 4)
  assert.equal(d.minChars, 2000)
  assert.equal(d.bash, 8000)
  assert.equal(d.reply, 16384)
  const o = effectiveConfig({ safePointRatio: 0.7, mask: { afterSteps: 6 }, hardRatio: false, nudge: { within: 0.2 } })
  assert.equal(o.safe, 0.7)
  assert.equal(o.after, 6)
  assert.equal(o.hard, false, 'false stays false')
  assert.equal(o.within, 0.2)
  assert.equal(o.minChars, 2000, 'unset mask keys fall back')
  const off = effectiveConfig({ mask: false })
  assert.equal(off.mask, false)
  assert.equal(off.after, false)
  // Review fix: a globally-disabled nudge must report false, not true.
  assert.equal(effectiveConfig({}).nudge, true, 'nudge on by default')
  assert.equal(effectiveConfig({ nudge: false }).nudge, false, 'nudge: false reported')
  assert.equal(effectiveConfig({ nudge: { enabled: false } }).nudge, false, 'nudge.enabled: false reported')
  console.log('F4 effectiveConfig ok')
}

// F7: subagent lineage lands in the preamble and survives re-renders.
{
  const { renderAnchorFile, parseAnchorSections } = await import('./anchor.js')
  const first = renderAnchorFile({ existing: null, goalText: 'child goal', todos: null, step: 1, now: 0, lineage: 'parent-session-42' })
  assert.match(first, /- parent session: parent-session-42/, 'lineage written')
  // Re-render WITHOUT the lineage param: the preamble line must survive.
  const again = renderAnchorFile({ existing: first, goalText: 'child goal', todos: null, step: 2, now: 1000 })
  assert.match(again, /- parent session: parent-session-42/, 'lineage survives re-render')
  assert.equal((again.match(/parent session/g) ?? []).length, 1, 'no duplicate lineage lines')
  // Main-chat anchors (no lineage) carry nothing.
  const plain = renderAnchorFile({ existing: null, goalText: 'g', todos: null, step: 1, now: 0 })
  assert.ok(!plain.includes('parent session'), 'no lineage for main chats')
  console.log('F7 anchor lineage ok')
}

// Attribution: harness-injected user-role blocks get a source label, so weak
// models stop reading repeated injections ("the user sent the same message
// for the 5th time") as user messages. See attribution.js + BUGS.md 2026-12-22.
{
  const { needsNoticeLabel, labelMessage, labelSurfaceInjections, noticePrefix, NOT_FROM_USER_MARKER } = await import('./attribution.js')
  const msg = (kind, text) => ({ role: 'user', source: kind === undefined ? undefined : { kind }, content: [{ type: 'text', text }] })

  // Which messages need the label.
  assert.equal(needsNoticeLabel(msg('user', 'fix the bug')), false, 'real user message untouched')
  for (const kind of ['user-rpc', 'user-approval', 'user-question-reply', 'schedule']) {
    assert.equal(needsNoticeLabel(msg(kind, 'x')), false, `${kind} is user-authored`)
  }
  assert.equal(needsNoticeLabel(msg(undefined, 'no source')), false, 'source-less = treated as the user')
  assert.equal(needsNoticeLabel({ role: 'assistant', source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'x' }] }), false, 'non-user roles never labeled')
  for (const kind of ['agent-instructions', 'runtime-context', 'skill-catalog', 'time-context', 'agent-message', 'subagent-settled', 'compact-checkpoint', 'dsh-restart-anywhere', 'team-message', 'webhook']) {
    assert.equal(needsNoticeLabel(msg(kind, 'injected text')), true, `${kind} gets labeled`)
  }
  // Already-framed text (cognitex's own anchor notice) is not re-labeled.
  const anchored = { role: 'user', source: { kind: 'cognitex-anchor' }, content: [{ type: 'text', text: `[task anchor — harness-injected system notice; ${NOT_FROM_USER_MARKER}] Goal: x` }] }
  assert.equal(needsNoticeLabel(anchored), false, 'anchor notice not double-framed')
  assert.equal(needsNoticeLabel(msg('agent-instructions', `baseline ${NOT_FROM_USER_MARKER}`)), false, 'first line carrying the marker is skipped')
  // Regression (live 2026-12-22, agent-instructions repl=0): the memory index
  // inside every agent-instructions baseline QUOTES the prefix mid-body. A
  // body-only match must NOT suppress the label, or the most-repeated
  // injection class is skipped by the fix itself.
  assert.equal(needsNoticeLabel(msg('agent-instructions', `instructions body\n- line quoting [harness-injected system notice — source: X; ${NOT_FROM_USER_MARKER}] verbatim`)), true, 'marker quoted mid-body does not suppress the label')
  assert.equal(needsNoticeLabel(msg('agent-instructions', '')), false, 'empty text has nothing to label')

  // The labeled copy: prefix leads, source identity + other blocks preserved.
  const original = { role: 'user', source: { kind: 'agent-instructions', baseline: true, baselineIdentity: 'x' }, content: [{ type: 'text', text: 'baseline instructions' }, { type: 'image', attachment: { attachmentId: 'a' } }] }
  const labeled = labelMessage(original, init => init)
  assert.ok(labeled.content[0].text.startsWith('[harness-injected system notice — source: agent-instructions;'), 'prefix names the source')
  assert.ok(labeled.content[0].text.includes(NOT_FROM_USER_MARKER), 'prefix states not-from-user')
  assert.deepEqual(labeled.source, original.source, 'source identity preserved (plugins match on it)')
  assert.deepEqual(labeled.content[1], original.content[0], 'original text block intact')
  assert.deepEqual(labeled.content[2], original.content[1], 'non-text blocks intact')
  assert.equal(labelMessage(msg('user', 'untouched'), () => { throw new Error('must not run') }).content[0].text, 'untouched', 'user message passes through')
  // 2026-12-27 review: a bare-string content (defensive; dsh always sends
  // blocks) is labeled instead of silently skipped.
  const stringy = { role: 'user', source: { kind: 'agent-instructions' }, content: 'injected text' }
  assert.equal(needsNoticeLabel(stringy), true, 'string content is labelable')
  const labeledStringy = labelMessage(stringy, init => init)
  assert.ok(labeledStringy.content[0].text.startsWith('[harness-injected system notice — source: agent-instructions;'), 'string-content prefix leads')
  assert.deepEqual(labeledStringy.content[1], { type: 'text', text: 'injected text' }, 'string content wrapped as a text block, not dropped')
  assert.ok(noticePrefix('subagent-settled').includes('source: subagent-settled'))

  // Surface walk: unlabeled injections get model-only labeled replacements;
  // user messages and already-labeled nodes are left alone; second pass is a
  // no-op; the durable log keeps the originals.
  const mkSession = () => {
    const events = []
    const surface = { nodes: [] }
    const append = (type, data, opts = {}) => {
      const event = { seq: events.length, type, data, ...(opts.sourceEventSeqs ? { sourceEventSeqs: opts.sourceEventSeqs } : {}) }
      events.push(event)
      const op = opts.surfaceOp
      if (op && op.op === 'replace') surface.nodes.splice(surface.nodes.indexOf(op.startSeq), 1, event.seq)
      else surface.nodes.push(event.seq)
      return event
    }
    append('system/message', { message: { role: 'system', content: [] } })
    append('user/message', msg('user', 'do the task'))
    append('user/message', msg('agent-instructions', 'baseline v1'))
    append('user/message', msg('agent-instructions', 'baseline v1'))
    append('user/message', msg('compact-checkpoint', 'This is an automatically generated checkpoint'))
    append('assistant/message', { message: { role: 'assistant', content: [] } })
    return { events, surface, append, eventAt: seq => events[seq] }
  }
  const session = mkSession()
  assert.equal(labelSurfaceInjections(session, init => init), 2, 'two injections labeled; compact-checkpoint is never replaced (dsh format rejects it)')
  const visible = session.surface.nodes.map(seq => session.eventAt(seq))
  const visibleUsers = visible.filter(e => e.type === 'user/message')
  assert.equal(visibleUsers.length, 4, 'user messages still four on the surface')
  visibleUsers.splice(visibleUsers.findIndex(e => e.data.source.kind === 'compact-checkpoint'), 1)
  assert.ok(visibleUsers.every(e => e.data.source.kind === 'user' || e.data.content[0].text.includes(NOT_FROM_USER_MARKER)), 'every visible injection is labeled')
  assert.equal(visibleUsers[0].data.content[0].text, 'do the task', 'the real user message is untouched')
  assert.equal(labelSurfaceInjections(session, init => init), 0, 'second pass is idempotent')
  assert.equal(session.events.filter(e => e.type === 'user/message').length, 6, 'originals stay in the durable log (4 + 2 replacements)')
  assert.ok(session.events.slice(6).every(e => e.type !== 'user/message' || e.sourceEventSeqs !== undefined), 'replacements cite what they shadow')
  console.log('attribution ok')
}

// ---- ledger (workstream A) ------------------------------------------------
{
  const { record, formatEntry, sha256, ledgerPath, setAppender, PLUGIN_VERSION } = await import('./ledger.js')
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

// Source scan: every catch in the plugin's source records to the ledger (or says why not).
{
  const { readFileSync: rf, readdirSync: rd } = await import('node:fs')
  const files = rd(new URL('.', import.meta.url)).filter(f => f.endsWith('.js') && !f.startsWith('test') && f !== 'client.js')
  const bad = []
  for (const f of files) {
    const src = rf(new URL(`./${f}`, import.meta.url), 'utf8')
    const re = /\bcatch\b\s*(\([^)]*\))?\s*\{|\.catch\(/g
    for (let m; (m = re.exec(src));) {
      const lineStart = src.lastIndexOf('\n', m.index) + 1
      if (/^\s*(\/\/|\*|\/\*)/.test(src.slice(lineStart, m.index + 1))) continue
      let i = m.index + m[0].length, depth = 1
      const open = m[0].endsWith('{') ? '{' : '('
      const close = open === '{' ? '}' : ')'
      for (; i < src.length && depth > 0; i++) { if (src[i] === open) depth++; else if (src[i] === close) depth-- }
      const block = src.slice(m.index, i)
      if (!/\brecord\(|ledger-exempt/.test(block)) bad.push(`${f}:${src.slice(0, m.index).split('\n').length}`)
    }
  }
  assert.deepEqual(bad, [], `catch blocks without record(...) or "// ledger-exempt: reason": ${bad.join(', ')}`)
  console.log('catch-scan ok')
}

// Bash cap keeps the full output with the session (not 48h /tmp) and ledgers it.
{
  const { statSync: st } = await import('node:fs')
  const { ledgerPath, sha256 } = await import('./ledger.js')
  const { reapOutputTree, OUTPUTS_MAX_AGE_MS, ANCHOR_MAX_AGE_MS: anchorAge } = await import('./index.js')
  const big = Array.from({ length: 900 }, (_, i) => `line ${i} ${'x'.repeat(20)}`).join('\n')
  const exec = { name: 'bash', callId: 'call/42', agent: { session: { id: 'out-sess' } } }
  const decision = { kind: 'accept', content: [{ type: 'text', text: big }] }
  const out = capBashDecision(exec, {}, decision, { maxChars: 2000, mode: 'head-tail' })
  const marker = out.content[0].text
  const path = join(COGNITEX_TEST_HOME, 'outputs', 'out-sess', 'call_42.txt')
  assert.ok(marker.includes(path), 'marker points at the per-session outputs path')
  assert.equal(readFileSync(path, 'utf8'), big, 'full output saved verbatim')
  assert.equal(st(path).mode & 0o777, 0o600); assert.equal(st(dirname(path)).mode & 0o777, 0o700)
  const entry = readFileSync(ledgerPath('out-sess'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).find(e => e.kind === 'bash-cap')
  assert.equal(entry.fullOutputPath, path); assert.equal(entry.fullOutputSha256, sha256(big)); assert.equal(entry.fullOutputBytes, Buffer.byteLength(big))
  assert.equal(entry.callId, 'call/42'); assert.equal(entry.beforeSha256, sha256(big)); assert.equal(entry.afterSha256, sha256(marker))
  // wx: a repeated call id never overwrites the earlier output.
  capBashDecision(exec, {}, { kind: 'accept', content: [{ type: 'text', text: big + 'DIFFERENT' }] }, { maxChars: 2000, mode: 'head-tail' })
  assert.equal(readFileSync(path, 'utf8'), big, 'first output untouched')
  assert.equal(readdirSync(dirname(path)).length, 2, 'second output stored under a new name')
  // retention = anchor retention (30 days), swept per session dir.
  assert.equal(OUTPUTS_MAX_AGE_MS, anchorAge)
  const old = join(dirname(path), 'old.txt'); writeFileSync(old, 'x'); utimesSync(old, new Date(Date.now() - 31 * 864e5), new Date(Date.now() - 31 * 864e5))
  assert.equal(reapOutputTree(join(COGNITEX_TEST_HOME, 'outputs')), 1)
  assert.ok(!existsSync(old) && existsSync(path), 'only the >30d file is reaped')
  console.log('bash output retention ok')
}

// Terse swap, notices, loop guard: nothing silent.
{
  const { installTerseSummarizer: install, TERSE_COMPACTION_INSTRUCTION: TERSE, CORE_INSTRUCTION_MARKER: MARK, TERSE_VARIANT } = await import('./terse-summary.js')
  const { sha256, ledgerPath } = await import('./ledger.js')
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
  const { queueNotice, takeNotices } = await import('./index.js')
  const { ledgerPath } = await import('./ledger.js')
  const sess = { id: 'notice-ledger' }
  for (let i = 0; i < 8; i += 1) queueNotice(sess, `cognitex: n${i}`)
  const text = takeNotices(sess)
  assert.ok(text.includes('+3 more notices dropped'), 'delivered block says how many were dropped')
  const rows = readFileSync(ledgerPath('notice-ledger'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(e => e.kind === 'notice')
  assert.equal(rows.filter(r => r.reason === 'queued').length, 5)
  assert.equal(rows.filter(r => r.reason === 'dropped-queue-full').length, 3, 'every dropped notice is ledgered with its text')
  console.log('notice ledger ok')
}
{
  const { createGuardRegistry, apply } = await import('./loop-guard.js')
  const { ledgerPath } = await import('./ledger.js')
  const handlers = {}
  const ctx = { on: (ev, fn) => { (handlers[ev] ??= []).push(fn) } }
  apply(ctx, { warnOn: 2, denyOn: 3 }, createGuardRegistry())
  const session = { id: 'lg-ledger' }; const agent = { session }
  const exec = n => ({ agent, name: 'grep', arguments: { q: 'same' }, callId: `c${n}` })
  let verdict
  for (let n = 1; n <= 4; n += 1) verdict = await handlers['tools/pre-execute'][0](exec(n), async () => ({ kind: 'accept' }))
  assert.equal(verdict.kind, 'deny')
  const rows = readFileSync(ledgerPath('lg-ledger'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(e => e.kind === 'loop-guard')
  assert.ok(rows.some(r => r.reason === 'deny' && r.callId), 'deny is ledgered with the call id')
  console.log('loop-guard ledger ok')
}

// apply() wiring: the plugin's listeners leave ledger entries (mask/curate paths are covered by unit tests above).
{
  const { apply, queueNotice } = await import('./index.js')
  const { ledgerPath } = await import('./ledger.js')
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

// workstream B: goal follows the user; checkpoint phrase; file modes
{
  const A = await import('./anchor.js')
  const { renderAnchorFile, renderAnchorInjection, firstUserText, latestHumanMessage, isRedirect, writeAnchorFile } = A
  const um = (text, kind) => ({ type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text }], source: { kind } } } })
  const mk = msgs => ({ surface: { nodes: msgs.map((_, i) => i) }, eventAt: s => msgs[s], deriveEventMessage: e => e.data.message })
  const todos = [{ content: 'a', status: 'in_progress' }]

  // pivot then 40 steps: the new goal is what gets injected
  let file = renderAnchorFile({ existing: null, goalText: 'build the parser', todos, step: 1, now: 0 })
  const sess = mk([um('build the parser', 'user'), um('ok', 'agent-instructions'), um('instead, write the docs', 'user')])
  const latest = latestHumanMessage(sess)
  assert.equal(latest.text, 'instead, write the docs')
  assert.equal(isRedirect(latest.text, todos), true, 'redirect word')
  assert.equal(isRedirect('also handle tabs', todos), false, 'plain follow-up')
  assert.equal(isRedirect('thanks, now the next thing', [{ content: 'a', status: 'completed' }]), true, 'todos done')
  file = renderAnchorFile({ existing: file, goalText: latest.text, resetGoal: true, todos, step: 2, now: 1 })
  for (let step = 3; step <= 42; step++) file = renderAnchorFile({ existing: file, goalText: firstUserText(sess), todos, step, now: step })
  for (const mode of ['periodic', 'stall', 'compaction']) {
    const t = renderAnchorInjection(file, { mode })
    assert.ok(t.includes('write the docs') && !t.includes('build the parser'), `${mode} injects new goal only`)
    assert.ok(!t.includes('**a**') && !t.includes('Current step'), `${mode}: no model-written step`)
  }
  assert.ok(/## Previous goals\n- build the parser/.test(file), 'old goal kept')
  let f2 = file
  for (let i = 0; i < 10; i++) f2 = renderAnchorFile({ existing: f2, goalText: `goal ${i}`, resetGoal: true, todos, step: i, now: i })
  assert.ok((f2.match(/^- /gm) ?? []).length < 20 && (f2.split('## Previous goals')[1].match(/^- /gm) ?? []).length <= 5, 'previous goals bounded')

  // B13: a real goal mentioning the phrase is not rewritten
  const g = "fix the 'automatically generated checkpoint' bug"
  const r1 = renderAnchorFile({ existing: null, goalText: g, todos, step: 1, now: 0 })
  const r2 = renderAnchorFile({ existing: r1, goalText: 'something else', todos, step: 2, now: 1 })
  assert.ok(r2.includes(g) && !r2.includes('something else'), 'phrase mid-goal is not self-healed')
  const bad = renderAnchorFile({ existing: null, goalText: 'This is an automatically generated checkpoint x', todos, step: 1, now: 0 })
  assert.ok(renderAnchorFile({ existing: bad, goalText: 'real', todos, step: 2, now: 1 }).includes('real'), 'checkpoint-leading goal still healed')

  // file modes
  const dir = join(mkdtempSync(join(tmpdir(), 'cognitex-mode-')), 'anchors')
  const p = join(dir, 's.md')
  assert.equal(writeAnchorFile(p, 'x'), true)
  assert.equal(statSync(p).mode & 0o777, 0o600, 'file 0600')
  assert.equal(statSync(dir).mode & 0o777, 0o700, 'dir 0700')

  // retainDays drives the reaper
  const { reapAnchorFiles } = await import('./index.js')
  const old = join(dir, 'old.md'); writeFileSync(old, 'x')
  const past = new Date(Date.now() - 3 * 86_400_000); utimesSync(old, past, past)
  assert.equal(reapAnchorFiles(dir, { maxAgeMs: 2 * 86_400_000 }), 1, 'retain window honoured')
  console.log('workstream B anchor ok')
}


// loop-guard fixes (workstream C): bash classification, per-call warns, quoted
// whitespace, masked-output deny text, shared mutating-tool list.
{
  const { createLoopGuard, normalizeValue, createGuardRegistry, apply } = await import('./loop-guard.js')
  const { MUTATING_TOOLS, DEFAULT_WRITE_TOOLS: wt } = await import('./reads.js')
  const bash = command => ({ command })

  // B1: sed -i then npm test x3 must not deny.
  {
    const g = createLoopGuard()
    g.observe('bash', bash('npm test')); g.observe('bash', bash('npm test'))
    const r = [g.observe('bash', bash("sed -i 's/a/b/' src/x.js")), ...[1, 2, 3].map(() => g.observe('bash', bash('npm test')))]
    assert.deepEqual(r.map(x => x.action), ['allow', 'allow', 'warn', 'deny'], 'sed -i resets: fresh ladder after the edit')
    const g2 = createLoopGuard()
    for (const c of ['npm test', 'npm test']) g2.observe('bash', bash(c))
    g2.observe('bash', bash('sed -i s/a/b/ x'))
    assert.equal(g2.observe('bash', bash('npm test')).action, 'allow')
    for (const c of ['patch -p1 < x.diff', 'git checkout -- f', 'git apply p', 'echo hi > f.txt', 'cat a | tee b', 'mv a b', 'rm -f a', 'npm install left-pad']) {
      const g3 = createLoopGuard(); g3.observe('bash', bash('npm test')); g3.observe('bash', bash('npm test'))
      g3.observe('bash', bash(c))
      assert.equal(g3.observe('bash', bash('npm test')).action, 'allow', `${c} counts as mutating`)
    }
    // Not mutating: reads, 2>&1, /dev/null, test runs: true identical polls still deny.
    for (const c of ['npm test 2>&1', 'git status > /dev/null', 'grep -r foo .', 'git diff']) {
      const g4 = createLoopGuard()
      assert.deepEqual([c, c, c].map(x => g4.observe('bash', bash(x)).action), ['allow', 'warn', 'deny'], `${c} is a poll`)
    }
    // A successful different bash call clears the repeated key's strikes.
    const g5 = createLoopGuard()
    g5.observe('bash', bash('npm test')); g5.observe('bash', bash('npm test'))
    g5.observe('bash', bash('make build')); g5.reportResult('bash', bash('make build'), false)
    assert.equal(g5.observe('bash', bash('npm test')).action, 'allow', 'successful different bash resets history')
  }

  // B14: whitespace inside quotes is significant.
  assert.notDeepEqual(normalizeValue("grep 'a  b' f"), normalizeValue("grep 'a b' f"))
  assert.equal(normalizeValue('echo   "x   y"   z;'), 'echo "x   y" z')
  assert.equal(normalizeValue('git  status;'), 'git status')

  // B15: one shared list.
  assert.deepEqual(wt, MUTATING_TOOLS)
  for (const t of ['multi_edit', 'notebook_edit', 'apply_patch']) assert.ok(MUTATING_TOOLS.includes(t))

  // Masked-output deny text + detector/strikes in ledger.
  {
    const g = createLoopGuard()
    const look = callId => (callId === 'c1' ? '42' : undefined)
    g.observe('grep', { q: 'x' }, 'c1', look); g.observe('grep', { q: 'x' }, 'c2', look)
    const d = g.observe('grep', { q: 'x' }, 'c3', look)
    assert.equal(d.action, 'deny'); assert.equal(d.strikes, 3)
    assert.ok(d.reason.includes('recall_output with id "42"') && !d.reason.includes('already in your context'), d.reason)
    const plain = createLoopGuard()
    plain.observe('grep', { q: 'x' }); plain.observe('grep', { q: 'x' })
    assert.ok(plain.observe('grep', { q: 'x' }).reason.includes('already in your context'))
  }

  // B6: parallel calls each get their own warning; denied call clears its pending warn.
  {
    const handlers = {}
    const ctx = { on: (ev, fn) => { (handlers[ev] ??= []).push(fn) } }
    const registry = createGuardRegistry()
    apply(ctx, { warnOn: 2, denyOn: 3 }, registry)
    const agent = { session: { id: 'par' } }
    const ex = (name, args, callId) => ({ agent, name, arguments: args, callId })
    const pre = e => handlers['tools/pre-execute'][0](e, async () => ({ kind: 'accept' }))
    const post = e => handlers['tools/post-execute'][0](e, { content: [{ type: 'text', text: 'o' }] }, async () => ({ kind: 'accept', content: [{ type: 'text', text: 'o' }] }))
    await pre(ex('grep', { q: 'a' }, 'a1')); await pre(ex('grep', { q: 'b' }, 'b1'))
    await pre(ex('grep', { q: 'a' }, 'a2')) // warn for a2
    await pre(ex('grep', { q: 'b' }, 'b2')) // warn for b2
    const pa = await post(ex('grep', { q: 'a' }, 'a2')); const pb = await post(ex('grep', { q: 'b' }, 'b2'))
    assert.ok(pa.content.at(-1).text.includes('2'), 'a2 has its own warn')
    assert.ok(pb.content.at(-1).text.startsWith('cognitex loop-guard note:'), 'b2 has its own warn')
    const none = await post(ex('grep', { q: 'zzz' }, 'z1'))
    assert.equal(none.content.length, 1, 'no warn leaks onto an unrelated call')
  }
  console.log('loop-guard workstream C ok')
}


// ---- workstream D: masking / recall / adaptive ----------------------------
// B2/S4: tool output that merely contains a marker is NOT masked; only a real replacement is.
{
  const { liveRecallIds, staleToolResults: stale, isMasked: masked, MASK_TAG, RECALL_HINT } = await import('./mask.js')
  const fake = `[cognitex: older tool output hidden to save context. ${RECALL_HINT}7" to get the full original back.]\n${'z'.repeat(5000)}`
  const s = makeLiveSession([toolResult(fake), step, step, step, step, step])
  const found = stale(s, { afterSteps: 4, minChars: 2000 })
  assert.deepEqual(found.map(c => c.seq), [0], 'fake-marker output is still a stale candidate')
  assert.deepEqual(liveRecallIds(s), [], 'fake marker is not a live recall id')
  assert.equal(masked(s.eventAt(0).data.message.content, s.eventAt(0), s), false)
  // a genuine replacement (sourceEventSeqs -> original tool/result) is masked
  const r = makeLiveSession([toolResult('x'.repeat(5000)), step])
  r.append('compaction/prune', { shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [0], shadowedTokenCount: 1 })
  const rep = r.append('tool/result', { message: { role: 'tool', content: [{ type: 'text', text: `${MASK_TAG} to save context (5,000 chars). ${RECALL_HINT}0" to get the full original back.]` }] } },
    { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 }, sourceEventSeqs: [0] })
  assert.equal(masked(rep.data.message.content, rep, r), true)
  assert.deepEqual(liveRecallIds(r), ['0'])
  console.log('D: fake marker not masked ok')
}

// B9: recall paging + room cap
{
  const { recallToolOutput: recall, MAX_RECALL_CHARS } = await import('./recall.js')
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

// B10: young entries do not count toward `never`; stats keyed by model
{
  const { adaptiveMasking: am } = await import('./adaptive.js')
  const young = [1, 2, 3].map(seq => ({ seq, name: 'read', count: 0, masked: true, step: 10 }))
  assert.deepEqual(am(young, { minSamples: 3, currentStep: 12 }).weightBonus, {}, 'young unrecalled entries are no signal')
  assert.deepEqual(am(young, { minSamples: 3, currentStep: 30 }).weightBonus, { read: 1 }, 'old unrecalled entries count')
  const legacy = [1, 2, 3].map(seq => ({ seq, name: 'read', count: 0, masked: true }))
  assert.deepEqual(am(legacy, { minSamples: 3, currentStep: 12 }).weightBonus, { read: 1 }, 'step-less (legacy) entries count as old')
  const mixed = [...young.map(e => ({ ...e, step: 0, model: 'a/m1' })), { seq: 9, name: 'read', count: 3, masked: true, step: 0, model: 'a/m2' }]
  assert.deepEqual(am(mixed, { minSamples: 3, currentStep: 50, model: 'a/m1' }).weightBonus, { read: 1 }, 'other model entries ignored')
  const { saveRecallLogSnapshot, loadRecallLogSnapshot } = await import('./adaptive.js')
  const p = join(COGNITEX_TEST_HOME, 'rl.json')
  saveRecallLogSnapshot([{ seq: 1, name: 'read', count: 0, masked: true, step: 4, model: 'a/m1' }], p)
  assert.deepEqual(loadRecallLogSnapshot(p), [{ seq: 1, name: 'read', count: 0, masked: true, step: 4, model: 'a/m1' }])
  console.log('D: adaptive bias ok')
}

// B15: path normalisation in supersededReads
{
  const { supersededReads: sup } = await import('./reads.js')
  const lines = n => Array.from({ length: n }, (_, i) => `${i + 1}: ${'c'.repeat(20)}`).join('\n')
  const call = (id, name, file_path) => ({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id, name, arguments: { file_path } }] } } })
  const res = (id, text) => ({ type: 'tool/result', data: { message: { role: 'tool', toolCallId: id, content: [{ type: 'text', text }] } } })
  const s = makeLiveSession([call('a', 'read', './src/a.js'), res('a', lines(40)), call('b', 'read', '/work/src/a.js'), res('b', lines(40))])
  assert.equal(sup(s, { minChars: 100, isMasked, cwd: '/work' }).length, 1, './x and /cwd/x are the same file')
  const s2 = makeLiveSession([call('a', 'read', 'src/a.js'), res('a', lines(40)), call('b', 'read', './src//a.js'), res('b', lines(40))])
  assert.equal(sup(s2, { minChars: 100, isMasked }).length, 1, 'no cwd: ./ and // normalised')
  console.log('D: path normalisation ok')
}


// ---- Workstream E: compaction cooldown, ghost busy, LRU, merge-on-save, terse restore ----
{
  const { createCompactionGate, ABSOLUTE_BACKSTOP_RATIO } = await import('./safe-point.js')
  // 32k window, big fixed prompt: usage stays over the ratio after every compaction (frees ~5%).
  // Driven like the pre-step: tick every step; compact when over ratio and the gate allows.
  const gate = createCompactionGate()
  let compactions = 0
  const skips = []
  for (let step = 1; step <= 30; step++) {
    gate.tick('s32k')
    const percent = 80 // always over the 65% ratio, below the 95% backstop
    const g = gate.check('s32k', percent)
    if (g.skip) { skips.push(g.reason); continue }
    compactions++
    gate.done('s32k', 0.05)
  }
  assert.ok(compactions <= Math.ceil(30 / 6), `at most one compaction per 6 steps, got ${compactions}`)
  assert.ok(skips.includes('cooldown') && skips.includes('low-gain'), 'skips carry a reason')
  // hard backstop is never skipped
  gate.done('s32k', 0.01); gate.tick('s32k')
  assert.equal(gate.check('s32k', ABSOLUTE_BACKSTOP_RATIO * 100).skip, false)
  // good gain: only the cooldown applies
  const g2 = createCompactionGate()
  g2.tick('a'); g2.done('a', 0.4)
  assert.equal(g2.check('a', 80).reason, 'cooldown')
  for (let i = 0; i < 6; i++) g2.tick('a')
  assert.equal(g2.check('a', 80).skip, false, 'cooldown over + good gain -> allowed')
  console.log('E cooldown ok')
}
{
  const { expireBusy, CHAT_BUSY_TTL_MS } = await import('./shared-pool.js')
  const chats = new Map([['ghost', { busy: true, at: 0 }], ['live', { busy: true, at: 1_000_000 + CHAT_BUSY_TTL_MS - 1000 }], ['idle', { busy: false, at: 0 }]])
  const expired = []
  expireBusy(chats, 1_000_000 + CHAT_BUSY_TTL_MS, undefined, id => expired.push(id))
  assert.deepEqual(expired, ['ghost'])
  assert.equal(chats.get('ghost').busy, false)
  assert.equal(chats.get('live').busy, true, 'recent chat stays busy')
  console.log('E ghost busy ok')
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
  const { saveCompactionCounts } = await import('./index.js')
  assert.equal(saveCompactionCounts(new Map([['mine', 2], ['shared-id', 3]]), p2), true)
  const merged = loadCompactionCounts(p2)
  assert.equal(merged.get('other-proc'), 7, "other writer's session kept")
  assert.equal(merged.get('mine'), 2)
  assert.equal(merged.get('shared-id'), 9, 'max wins')
  assert.deepEqual(readdirSync(dir).filter(f => f.includes('.tmp-')), [])
  // recall log: other writer's rows kept, counts max'd
  const { saveRecallLogSnapshot, loadRecallLogSnapshot } = await import('./adaptive.js')
  const p3 = join(dir, 'recall.json')
  saveRecallLogSnapshot([{ seq: 1, name: 'bash', count: 4, masked: true }, { seq: 2, name: 'read', count: 0, masked: true }], p3)
  saveRecallLogSnapshot([{ seq: 1, name: 'bash', count: 1, masked: true }, { seq: 3, name: 'read', count: 0, masked: true }], p3)
  const rows = loadRecallLogSnapshot(p3)
  assert.deepEqual(rows.map(r => r.seq).sort(), [1, 2, 3])
  assert.equal(rows.find(r => r.seq === 1).count, 4)
  console.log('E LRU + merge ok')
}
{
  const { installTerseSummarizer: inst, uninstallTerseSummarizer: uninst, TERSE_COMPACTION_INSTRUCTION: T, terseCanaryState: cs } = await import('./terse-summary.js')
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


// ---- workstream F: files, config, compatibility ---------------------------
{
  const { mkdtempSync: mk, symlinkSync, lstatSync, writeFileSync: wf, readFileSync: rf, existsSync: ex, mkdirSync: md } = await import('node:fs')
  const { ensureDir, writeFileSafe, appendSafe } = await import('./safefs.js')
  const { ledgerPath, record: rec, setLedgerMaxBytes } = await import('./ledger.js')
  const idx = await import('./index.js')
  const mode = p => lstatSync(p).mode & 0o777
  const root = mk(join(tmpdir(), 'cognitex-f-'))

  // modes + symlink refusal
  const d = join(root, 'a', 'b'); ensureDir(d)
  assert.equal(mode(d), 0o700, 'dir 0700')
  writeFileSafe(join(d, 'f.json'), '{}'); assert.equal(mode(join(d, 'f.json')), 0o600, 'file 0600')
  appendSafe(join(d, 'l.jsonl'), 'x\n'); assert.equal(mode(join(d, 'l.jsonl')), 0o600)
  const victim = join(root, 'victim'); wf(victim, 'KEEP')
  symlinkSync(victim, join(d, 'evil'))
  assert.throws(() => writeFileSafe(join(d, 'evil'), 'pwn'), /symlink/, 'write through symlink refused')
  assert.throws(() => appendSafe(join(d, 'evil'), 'pwn'), /symlink|ELOOP/, 'append through symlink refused')
  assert.equal(rf(victim, 'utf8'), 'KEEP')
  symlinkSync(root, join(COGNITEX_TEST_HOME, 'linkdir'))
  assert.throws(() => ensureDir(join(COGNITEX_TEST_HOME, 'linkdir', 'x')), /symlink/, 'symlinked dir component under home refused')
  symlinkSync(root, join(root, 'linkdir'))

  // ledger rotation
  setLedgerMaxBytes(300)
  for (let i = 0; i < 12; i += 1) rec({ id: 'rot' }, 'nudge', { reason: 'x'.repeat(60), i })
  setLedgerMaxBytes(10 * 1024 * 1024)
  assert.ok(ex(`${ledgerPath('rot')}.1`), 'ledger rotated past the cap')
  assert.ok(lstatSync(ledgerPath('rot')).size < 1500, 'live ledger stays small')

  // output size + session caps, modes
  const s = { id: 'f-cap' }
  const saved = idx.saveFullOutput(s, 'c1', 'A'.repeat(1000) + 'TAILMARK', { maxBytes: 100 })
  assert.equal(saved.truncated, true); assert.ok(saved.bytes <= 200)
  assert.ok(rf(saved.path, 'utf8').endsWith('TAILMARK'), 'tail kept')
  assert.equal(mode(saved.path), 0o600); assert.equal(mode(dirname(saved.path)), 0o700)
  const q = { id: 'f-quota' }
  assert.ok(idx.saveFullOutput(q, 'a', 'x'.repeat(150), { maxBytes: 1000, sessionMaxBytes: 200 }))
  assert.equal(idx.saveFullOutput(q, 'b', 'y'.repeat(150), { maxBytes: 1000, sessionMaxBytes: 200 }), undefined, 'session quota stops saving')
  const rows = rf(ledgerPath('f-quota'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.ok(rows.some(r => r.reason === 'full-output-session-quota'), 'quota ledgered')
  // symlinked session output dir refused
  md(join(COGNITEX_TEST_HOME, 'outputs'), { recursive: true })
  symlinkSync(root, join(COGNITEX_TEST_HOME, 'outputs', 'f-link'))
  assert.equal(idx.saveFullOutput({ id: 'f-link' }, 'c', 'zzz'), undefined, 'symlinked outputs dir refused')
  // legacy /tmp dir not written
  idx.saveFullOutput({ id: 'f-legacy' }, 'f-legacy-zzz', 'q')
  assert.ok(!ex(join(tmpdir(), 'cognitex-output', 'f-legacy-zzz.txt')) && !ex(join(tmpdir(), 'cognitex-output', 'f-legacy', 'f-legacy-zzz.txt')), 'legacy /tmp dir not written')

  // bad regex falls back
  assert.equal(idx.compileBashCapPattern('(a+)+$').fallback, 'nested-quantifier')
  assert.equal(idx.compileBashCapPattern('([').fallback, 'invalid-regex')
  assert.equal(idx.compileBashCapPattern('x'.repeat(500)).fallback, 'too-long')
  assert.equal(idx.compileBashCapPattern(42).fallback, 'wrong-type')
  assert.ok(idx.compileBashCapPattern('boom|bad').pattern.test('BOOM'))
  assert.equal(idx.compileBashCapPattern(undefined).pattern, undefined)

  // isError bash results are capped too
  const big = 'e'.repeat(20000)
  const out = idx.capBashDecision({ name: 'bash', callId: 'ie', agent: { session: { id: 'f-err' } } }, { isError: true, content: [{ type: 'text', text: big }] }, { kind: 'accept', content: [{ type: 'text', text: big }] }, { maxChars: 2000, mode: 'head-tail' })
  assert.ok(out.content[0].text.length < 5000, 'isError result capped')

  // marker no longer claims sandbox /tmp
  const { capBashText } = await import('./reads.js')
  assert.ok(!/sandbox|its \/tmp is separate/.test(capBashText('z'.repeat(9000), 2000, '/h/o.txt')))

  // trace path
  assert.equal(idx.traceTarget(join(COGNITEX_TEST_HOME, 't.jsonl')).ok, true)
  assert.equal(idx.traceTarget(join(d, 'evil')).ok, false, 'symlink trace refused')
  assert.equal(idx.traceTarget(join(root, 'linkdir', 'p.jsonl')).ok, false, 'symlinked parent refused')

  // compat gate
  assert.equal(idx.checkDshCompat('0.2.2-rc.1').ok, true)
  assert.equal(idx.checkDshCompat('0.2.0-rc.2').ok, true)
  assert.equal(idx.checkDshCompat('0.1.9').ok, false)
  assert.equal(idx.checkDshCompat('1.0.0').ok, false)
  assert.equal(idx.checkDshCompat(undefined).ok, true, 'unknown version is allowed (recorded)')
  const mount = () => {
    const handlers = {}
    const self = { on(e, fn) { (handlers[e] ??= []).push(fn) }, get: () => undefined, inject() {}, tools: { register() {} }, logger: { info() {}, warn() {} }, plugin(spec) { spec.apply(self); return { dispose() {} } } }
    idx.apply(self, { anchor: false, loopGuard: false })
    return handlers
  }
  idx.setDshVersionForTest('0.2.2-rc.1'); const okH = mount()
  idx.setDshVersionForTest('9.0.0'); const badH = mount()
  idx.setDshVersionForTest(undefined)
  assert.equal(badH['agent/pre-step'].length, okH['agent/pre-step'].length - 1, 'attribution relabel not mounted outside the tested range')
  const g = rf(ledgerPath(null), 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.ok(g.some(r => r.kind === 'compat' && r.reason === 'dsh-version-untested'), 'gate ledgered')
  console.log('workstream F ok')
}


// live-test fixes: recall schema declares total/offset; bash description ignored by loop guard
{
  const { createLoopGuard } = await import('./loop-guard.js')
  const g = createLoopGuard()
  const r = [1, 2, 3].map(i => g.observe('bash', { command: 'cat status.txt', description: `poll ${i}` }).action)
  assert.deepEqual(r, ['allow', 'warn', 'deny'], 'bash description must not defeat loop detection')
  const src = (await import('node:fs')).readFileSync(new URL('./index.js', import.meta.url), 'utf8')
  assert.ok(/truncated: \{ type: 'boolean' \},\s+total: \{ type: 'integer' \},\s+offset: \{ type: 'integer' \}/.test(src), 'recall_output schema declares total and offset')
  console.log('live-test fixes ok')
}

// live-test fixes 2: failed compaction backs off; mask-caused usage drop is absorbed
{
  const { createCompactionGate } = await import('./safe-point.js')
  const g = createCompactionGate()
  for (let k = 0; k < 8; k++) g.tick('s')
  assert.equal(g.check('s', 70).skip, false, 'no history: allowed')
  g.failed('s')
  assert.equal(g.check('s', 70).skip, true, 'failed compaction starts a cooldown')
  assert.equal(g.check('s', 70).reason, 'cooldown')
  for (let k = 0; k < 6; k++) g.tick('s')
  assert.equal(g.check('s', 70).reason, 'low-gain', 'after cooldown a zero-gain failure still backs off')
  assert.equal(g.check('s', 96).skip, false, 'absolute backstop always compacts')
  const idx = await import('./index.js')
  assert.equal(typeof idx.absorbUsageDrop, 'function')
  idx.absorbUsageDrop({}, 40) // unknown agent: no throw
  console.log('live-test fixes 2 ok')
}

// live-test fixes 3: no usage-drop heuristic for compaction; output dir reaper uses rmdirSync
{
  const src = (await import('node:fs')).readFileSync(new URL('./index.js', import.meta.url), 'utf8')
  assert.ok(!/st\.lastPercent - percent > 15/.test(src), 'usage drop alone must not count as a compaction')
  assert.ok(!/rmSync\(dir, \{ recursive: false \}\)/.test(src), 'empty dir removal uses rmdirSync')
  console.log('live-test fixes 3 ok')
}
