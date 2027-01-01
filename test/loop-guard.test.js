import './helpers/test-home.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// loop-guard v2: near-dups, warn->deny escalation, alternation, error-blind
{
  const { createLoopGuard } = await import('../src/loop-guard/loop-guard-core.js')
  const { normalizeValue } = await import('../src/loop-guard/call-keys.js')
  const { alternatingTailLen } = await import('../src/loop-guard/alternation.js')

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

// loop-guard: the deny message mentions the A-B-A-B run as soon as it is
// alternationMin long, not only at 6+ (a 4-5 run hitting the strike deny is
// exactly when the model needs the "you are cycling" steer).
{
  const { createLoopGuard } = await import('../src/loop-guard/loop-guard-core.js')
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

// B1: loop guard never counts an ignored (zero-arg) tool — context_status
// repeated after every finished step must not trip warn/deny.
{
  const { createLoopGuard } = await import('../src/loop-guard/loop-guard-core.js')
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

// W13: the guard registry survives a remount (same registry, new ctx) —
// strikes accumulated before a settings change still deny after it.
{
  const { createGuardRegistry } = await import('../src/loop-guard/guard-registry.js')
  const { applyLoopGuard: apply } = await import('../src/loop-guard/loop-guard-hooks.js')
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
  const { createLoopGuard } = await import('../src/loop-guard/loop-guard-core.js')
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
  const { createGuardRegistry } = await import('../src/loop-guard/guard-registry.js')
  const { applyLoopGuard: apply } = await import('../src/loop-guard/loop-guard-hooks.js')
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

{
  const { createGuardRegistry } = await import('../src/loop-guard/guard-registry.js')
  const { applyLoopGuard: apply } = await import('../src/loop-guard/loop-guard-hooks.js')
  const { ledgerPath } = await import('../src/infra/ledger.js')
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

// loop-guard fixes (workstream C): bash classification, per-call warns, quoted
// whitespace, masked-output deny text, shared mutating-tool list.
{
  const { createLoopGuard } = await import('../src/loop-guard/loop-guard-core.js')
  const { normalizeValue } = await import('../src/loop-guard/call-keys.js')
  const { createGuardRegistry } = await import('../src/loop-guard/guard-registry.js')
  const { applyLoopGuard: apply } = await import('../src/loop-guard/loop-guard-hooks.js')
  const { MUTATING_TOOLS, DEFAULT_WRITE_TOOLS: wt } = await import('../src/masking/tool-names.js')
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
