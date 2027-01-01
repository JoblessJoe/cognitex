import './helpers/test-home.js'
import { makeLiveSession } from './helpers/session-doubles.js'
import assert from 'node:assert/strict'
import { mkdtempSync, utimesSync, writeFileSync, existsSync, rmSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_SUMMARY_HINTS } from '../src/context/prompt-trim.js'
import { compactionAnchorText } from '../src/compaction/rehydration.js'

// anchor: goal capture, file render/preserve, injection, stall tracker
{
  const { anchorPath } = await import('../src/anchor/anchor-paths.js')
  const { firstUserText } = await import('../src/anchor/goal-capture.js')
  const { currentTodos, currentStep, completedCountOf } = await import('../src/anchor/todo-plan.js')
  const { parseAnchorSections, replaceAnchorSection, SEC_GOAL, SEC_WHY, SEC_SUCCESS, SEC_CURRENT, SEC_DECISIONS } = await import('../src/anchor/anchor-sections.js')
  const { renderAnchorFile } = await import('../src/anchor/anchor-file-render.js')
  const { renderAnchorInjection } = await import('../src/anchor/anchor-injection-text.js')
  const { writeAnchorFile, readAnchorFile } = await import('../src/anchor/anchor-file-io.js')
  const { createStallTracker } = await import('../src/anchor/stall-tracker.js')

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

// anchor fixes: checkpoint preamble is never the goal; re-render never stacks headings
{
  const { firstUserText } = await import('../src/anchor/goal-capture.js')
  const { renderAnchorFile } = await import('../src/anchor/anchor-file-render.js')
  const { parseAnchorSections, SEC_GOAL } = await import('../src/anchor/anchor-sections.js')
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
  const { firstUserText } = await import('../src/anchor/goal-capture.js')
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

// goal-anchor research gaps: summary hint cross-references the anchor; auto compaction lists live recall ids
assert.ok(DEFAULT_SUMMARY_HINTS.includes('[task anchor]'))
{
  const file = '# Task anchor\n\n## Goal (verbatim — do not paraphrase)\nShip the thing\n'
  assert.ok(compactionAnchorText(file, ['4', '9']).includes('Recall ids still available via recall_output (oldest first): 4, 9.'))
  assert.ok(!compactionAnchorText(file, []).includes('recall_output'))
}
console.log('anchor research-gap tests ok')

// anchor: a checkpoint is recognized structurally (source kind), not only by
// its text framing; and an explicitly human `user` source wins the allowlist.
{
  const { firstUserText } = await import('../src/anchor/goal-capture.js')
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

// anchor reaping: files older than the age cap are removed, fresh ones and
// non-.md entries are untouched; a missing directory is a no-op.
{
  const { reapAnchorFiles, ANCHOR_MAX_AGE_MS } = await import('../src/anchor/anchor-reaper.js')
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

// B3: firstUserText never returns an anchor injection, not even as fallback.
{
  const { firstUserText } = await import('../src/anchor/goal-capture.js')
  const { ANCHOR_NOTICE } = await import('../src/anchor/anchor-injection-text.js')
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

// B8: anchor writes are atomic (no .tmp left behind) and the reaper also
// reaps orphaned tmp files (B10 companion).
{
  const { writeAnchorFile, readAnchorFile } = await import('../src/anchor/anchor-file-io.js')
  const { reapAnchorFiles, ANCHOR_MAX_AGE_MS } = await import('../src/anchor/anchor-reaper.js')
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

// F1: replaceAnchorSection edits one section, refuses the Goal, keeps order.
{
  const { replaceAnchorSection, parseAnchorSections, sectionBody, SEC_GOAL, SEC_WHY, SEC_SUCCESS, SEC_DECISIONS } = await import('../src/anchor/anchor-sections.js')
  const { renderAnchorFile } = await import('../src/anchor/anchor-file-render.js')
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

// F7: subagent lineage lands in the preamble and survives re-renders.
{
  const { renderAnchorFile } = await import('../src/anchor/anchor-file-render.js')
  const { parseAnchorSections } = await import('../src/anchor/anchor-sections.js')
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

// workstream B: goal follows the user; checkpoint phrase; file modes
{
  const { renderAnchorFile } = await import('../src/anchor/anchor-file-render.js')
  const { renderAnchorInjection } = await import('../src/anchor/anchor-injection-text.js')
  const { firstUserText, latestHumanMessage, isRedirect } = await import('../src/anchor/goal-capture.js')
  const { writeAnchorFile } = await import('../src/anchor/anchor-file-io.js')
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
  const { reapAnchorFiles } = await import('../src/anchor/anchor-reaper.js')
  const old = join(dir, 'old.md'); writeFileSync(old, 'x')
  const past = new Date(Date.now() - 3 * 86_400_000); utimesSync(old, past, past)
  assert.equal(reapAnchorFiles(dir, { maxAgeMs: 2 * 86_400_000 }), 1, 'retain window honoured')
  console.log('workstream B anchor ok')
}
