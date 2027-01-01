import './helpers/test-home.js'
import { makeLiveSession } from './helpers/session-doubles.js'
import assert from 'node:assert/strict'

// B2: goalSurvivedOnSurface must not count our own anchor injections.
{
  const { goalSurvivedOnSurface } = await import('../src/anchor/anchor-survival.js')
  const { ANCHOR_NOTICE } = await import('../src/anchor/anchor-injection-text.js')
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

// F3: latestSummaryText finds the <compacted-summary> frame; checkSurvival
// reports goal loss and lost recall ids.
{
  const { latestSummaryText, checkSurvival } = await import('../src/anchor/anchor-survival.js')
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
