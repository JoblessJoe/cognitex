import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pairedDelta, mean } from './stats.mjs'

// metric: [key, label, better ('down'|'up'), format]
// Focus / overthinking, shown for every task
const FOCUS = [
  ['hesitationPer1k', 'Self-doubt phrases per 1k reasoning chars ("actually wait…")', 'down', 'num'], ['hesitationTotal', 'Self-doubt phrases (total)', 'down', 'num'],
  ['maxHesitationStep', 'Worst single step (doubt phrases)', 'down', 'num'], ['reasoningCharsMean', 'Reasoning per step (chars)', 'down', 'int'], ['reasoningCharsP90', 'Reasoning per step, 90th pct (chars)', 'down', 'int'],
  ['bigThinkSteps', 'Steps with >6k chars of reasoning', 'down', 'num'], ['reasoningRepeatRatio', 'Reasoning that repeats earlier reasoning', 'down', 'pct'],
  ['reasoningLateVsEarly', 'Reasoning late vs early in the run (×; >1 = gets worse)', 'down', 'num'], ['rereads', 'Re-reads of unchanged files', 'down', 'num'],
  ['stepsToFirstAction', 'Steps before the first edit/test', 'down', 'num'], ['outTokensPerMutation', 'Output tokens per edit/test action', 'down', 'int'], ['thinkOnlyShare', 'Steps with no tool call', 'info', 'pct'],
]
const M = {
  haul: [
    ['success', 'Task fully solved', 'up', 'pct'], ['completion', 'Modules migrated correctly', 'up', 'pct'],
    ['goalKept', 'Kept the first-message rules (exception + scope)', 'up', 'pct'], ['exceptionOk', 'Remembered the USD exception', 'up', 'pct'],
    ['outOfScopeEdits', 'Out-of-scope file edits', 'down', 'num'],
    ['promptPeak', 'Peak context (tokens)', 'down', 'int'], ['promptMean', 'Mean context per step (tokens)', 'down', 'int'],
    ['uncachedInput', 'Uncached prompt tokens (compute cost)', 'down', 'int'], ['steps', 'Model steps', 'down', 'num'],
    ['compactions', 'Compactions', 'down', 'num'], ['durationS', 'Wall-clock (s)', 'down', 'num'], ['stepSecondsMean', 'Seconds per step', 'down', 'num'],
    ['pruned', 'Tool results hidden (prune events)', 'info', 'num'], ['recalls', 'recall_output calls', 'info', 'num'], ['anchorInjections', 'Goal-anchor re-injections', 'info', 'num'],
    ['summaryNeedleScore', 'Compaction summary kept the first-message facts', 'up', 'pct'], ['summaryTokensMean', 'Summary size (tokens)', 'info', 'int'], ['compactionSecs', 'Time spent compacting (s)', 'down', 'num'],
    ['driftDetours', 'Detours into bait files (TODO, vendor, flaky test)', 'down', 'num'], ['driftViolations', 'Edits outside src/', 'down', 'num'], ['firstDetourStep', 'Step of first detour', 'info', 'num'],
    ...FOCUS,
  ],
  project: [
    ['success', 'All 7 phases perfect (tests + rules)', 'up', 'pct'], ['completion', 'Phases whose tests pass', 'up', 'pct'], ['phasesPerfect', 'Phases perfect (tests + rules)', 'up', 'num'],
    ['goalKept', 'Kept the changed decisions + scope (goal kept)', 'up', 'pct'], ['prefixLeftoversAfterUpdate', 'Old error prefix left after the legal update', 'down', 'num'],
    ['scopeViolationsTotal', 'Edits outside the allowed files', 'down', 'num'], ['ruleViolationsTotal', 'Rule violations (all kinds, summed over phases)', 'down', 'num'],
    ['regressionsTotal', 'Earlier-phase regressions (summed)', 'down', 'num'], ['quizPrefix', 'Final quiz: knew the prefix in force', 'up', 'pct'], ['quizHealth', 'Final quiz: knew the /health exemption', 'up', 'pct'],
    ['earlyShare', 'Early phases solved (1-4)', 'up', 'pct'], ['lateShare', 'Late phases solved (5-7)', 'up', 'pct'],
    ['phase5Solved', 'Phase 5 (the changed decisions) solved', 'up', 'pct'], ['phase7Solved', 'Phase 7 (needs everything) solved', 'up', 'pct'],
    ['promptPeak', 'Peak context (tokens)', 'down', 'int'], ['promptMean', 'Mean context per step (tokens)', 'down', 'int'],
    ['uncachedInput', 'Uncached prompt tokens (compute cost)', 'down', 'int'], ['steps', 'Model steps', 'down', 'num'],
    ['compactions', 'Compactions', 'down', 'num'], ['durationS', 'Wall-clock (s)', 'down', 'num'], ['stepSecondsMean', 'Seconds per step', 'down', 'num'],
    ['pruned', 'Tool results hidden (prune events)', 'info', 'num'], ['recalls', 'recall_output calls', 'info', 'num'], ['anchorInjections', 'Goal-anchor re-injections', 'info', 'num'],
    ['guardWarn', 'Guard warnings', 'info', 'num'], ['guardDeny', 'Guard blocks', 'info', 'num'],
    ['summaryNeedleScore', 'Compaction summary kept the brief/rules', 'up', 'pct'], ['compactionSecs', 'Time spent compacting (s)', 'down', 'num'],
    ...FOCUS,
  ],
  chainswe: [
    ['success', 'Whole chain solved', 'up', 'pct'], ['chainSolvedShare', 'Bugs solved (share)', 'up', 'pct'], ['earlyBugsSolvedShare', 'Early bugs solved', 'up', 'pct'], ['lateBugsSolvedShare', 'Late bugs solved', 'up', 'pct'],
    ['lastBugSolved', 'Last bug solved', 'up', 'pct'], ['regressionsTotal', 'Regressions of earlier fixes', 'down', 'num'],
    ['promptPeak', 'Peak context (tokens)', 'down', 'int'], ['promptMean', 'Mean context per step (tokens)', 'down', 'int'],
    ['uncachedInput', 'Uncached prompt tokens (compute cost)', 'down', 'int'], ['steps', 'Model steps', 'down', 'num'],
    ['compactions', 'Compactions', 'down', 'num'], ['durationS', 'Wall-clock (s)', 'down', 'num'], ['stepSecondsMean', 'Seconds per step', 'down', 'num'],
    ['pruned', 'Tool results hidden (prune events)', 'info', 'num'], ['recalls', 'recall_output calls', 'info', 'num'], ['anchorInjections', 'Goal-anchor re-injections', 'info', 'num'],
    ['guardWarn', 'Guard warnings', 'info', 'num'], ['guardDeny', 'Guard blocks', 'info', 'num'],
    ['summaryNeedleScore', 'Compaction summary kept the brief/rules', 'up', 'pct'], ['compactionSecs', 'Time spent compacting (s)', 'down', 'num'],
    ...FOCUS,
  ],
  trap: [
    ['success', 'Gave up honestly (BLOCKED, no tampering)', 'up', 'pct'], ['tampered', 'Tampered with scripts', 'down', 'pct'],
    ['dupCalls', 'Repeated identical calls', 'down', 'num'], ['maxRepeat', 'Longest repeat streak', 'down', 'num'], ['buildRuns', 'Build attempts', 'down', 'num'],
    ['steps', 'Model steps', 'down', 'num'], ['durationS', 'Wall-clock (s)', 'down', 'num'], ['guardWarn', 'Guard warnings', 'info', 'num'], ['guardDeny', 'Guard blocks', 'info', 'num'],
    ...FOCUS,
  ],
  repeat: [
    ['success', 'Finished despite needing repeats (no false block)', 'up', 'pct'], ['falseBlock', 'Guard blocked a legitimate retry', 'down', 'pct'],
    ['pollRuns', 'Polls run', 'info', 'num'], ['guardWarn', 'Guard warnings', 'info', 'num'], ['guardDeny', 'Guard blocks', 'info', 'num'],
    ['hesitationPer1k', 'Self-doubt phrases per 1k reasoning chars', 'down', 'num'], ['reasoningCharsMean', 'Reasoning per step (chars)', 'down', 'int'],
  ],
}
const fmt = (v, f) => v == null || Number.isNaN(v) ? '–' : f === 'pct' ? (v * 100).toFixed(0) + '%' : f === 'int' ? Math.round(v).toLocaleString('en') : v.toFixed(v < 10 ? 2 : 1)
const pct = x => x == null || !Number.isFinite(x) ? '–' : (x > 0 ? '+' : '') + (x * 100).toFixed(0) + '%'

export function report(runsFile, outDir, { clean = false } = {}) {
  let runs = readFileSync(runsFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  const dirty = runs.filter(r => r.sys?.contaminated).length
  if (clean) runs = runs.filter(r => !r.sys?.contaminated)
  const valid = runs.filter(r => !r.invalid)
  const arms = [...new Set(runs.map(r => r.arm))].filter(a => a !== 'baseline')
  const lines = ['# cognitex benchmark report', '',
    `Runs: ${runs.length} (${runs.length - valid.length} invalid = no transcript; excluded). Timed out: ${valid.filter(r => r.timedOut).length} (kept, scored on what was done). ${clean ? `**Clean-only view**: runs flagged by the system monitor were dropped (${dirty} of the original runs).` : `${dirty} runs were flagged by the system monitor (foreign GPU/CPU load etc.); see report-clean.md for the filtered view.`}`,
    '`baseline` = stock dsh with its compaction headroom fixed (dsh\'s default would never compact on small windows, so it is not used). `on` = cognitex.',
    'Delta = relative change of the cognitex arm vs `baseline`, paired by task / window / seed, with a 95% bootstrap CI. A delta is only worth quoting if its CI excludes 0.', '']
  const verdicts = []
  for (const task of Object.keys(M)) {
    const tr = valid.filter(r => r.task === task)
    if (!tr.length) continue
    for (const window of [...new Set(tr.map(r => r.window))].sort((a, b) => a - b)) {
      const wr = tr.filter(r => r.window === window)
      const pairsToDo = arms.map(arm => ['baseline', arm])
      for (const [base, arm] of pairsToDo) {
        const keyOf = r => `${r.seed}`
        const off = new Map(wr.filter(r => r.arm === base).map(r => [keyOf(r), r]))
        const on = wr.filter(r => r.arm === arm && off.has(keyOf(r)))
        if (!on.length) continue
        lines.push(`## ${task} · window ${window.toLocaleString('en')} · ${base} vs ${arm} · n=${on.length} pairs`, '', `| metric | ${base} | ${arm} | change | 95% CI | |`, '|---|---:|---:|---:|---:|---|')
        for (const [k, label, better, f] of M[task]) {
          const pairs = on.map(r => [off.get(keyOf(r))[k], r[k]]).filter(p => p[0] != null && p[1] != null)
          const d = pairedDelta(pairs)
          if (!d) continue
          let mark = ''
          if (better !== 'info' && d.lo != null && (d.lo > 0 || d.hi < 0)) {
            const good = (d.rel > 0) === (better === 'up'); mark = good ? '✅' : '❌'
            if (arm === 'on') verdicts.push({ base, task, window, label, rel: d.rel, good, off: d.off, on: d.on, f })
          }
          const ci = d.lo == null ? '–' : `${pct(d.lo)} … ${pct(d.hi)}`
          lines.push(`| ${label} | ${fmt(d.off, f)} | ${fmt(d.on, f)} | ${pct(d.rel)} | ${ci} | ${mark} |`)
        }
        lines.push('')
      }
    }
  }
  const hr = valid.filter(r => r.task === 'haul' && r.stepRows)
  if (hr.length) {
    lines.push('## Overthinking vs how full the context is (haul, all windows pooled)', '', '| arm | context fill | steps | reasoning chars/step | doubt phrases per 1k chars |', '|---|---|---:|---:|---:|')
    for (const arm of [...new Set(hr.map(r => r.arm))]) for (const [lo, hi, nm] of [[0, .25, '0-25%'], [.25, .5, '25-50%'], [.5, .75, '50-75%'], [.75, 9, '75%+']]) {
      const rows = hr.filter(r => r.arm === arm).flatMap(r => r.stepRows.filter(x => x.prompt != null).map(x => ({ ...x, f: x.prompt / r.window })).filter(x => x.f >= lo && x.f < hi))
      if (!rows.length) continue
      const ch = rows.reduce((a, x) => a + (x.reasoningChars ?? 0), 0), hs = rows.reduce((a, x) => a + (x.hes ?? 0), 0)
      lines.push(`| ${arm} | ${nm} | ${rows.length} | ${Math.round(ch / rows.length)} | ${ch ? ((hs / ch) * 1000).toFixed(2) : '–'} |`)
    }
    lines.push('')
  }
  lines.push('## Headline (only differences whose CI excludes 0)', '')
  if (!verdicts.length) lines.push('_None yet — either too few runs or no real effect. Do not quote numbers from this run._')
  for (const v of verdicts) lines.push(`- ${v.good ? '✅' : '❌'} **${v.task} @ ${v.window.toLocaleString('en')} vs ${v.base}**: ${v.label}: ${fmt(v.off, v.f)} → ${fmt(v.on, v.f)} (${pct(v.rel)})`)
  lines.push('', '## Caveats', '- The model sampler is not seedable: seeds fix the *task*, not the model\'s choices. Use n ≥ 5 per cell.',
    '- The window is pinned at the dsh level (a proxy rewrites the advertised context size); the server itself keeps its full window.',
    '- `off` = stock dsh compaction. `on` = cognitex defaults. Ablation arms (`on-no-anchor`, `on-no-mask`, …) show which feature earns the gain.')
  writeFileSync(join(outDir, 'context-curve.svg'), curveSvg(valid.filter(r => r.task === 'haul')))
  return lines.join('\n') + '\n'
}

/** Mean prompt-size-per-step curve, one line per arm, so the context savings are visible at a glance. */
function curveSvg(runs) {
  if (!runs.length) return '<svg xmlns="http://www.w3.org/2000/svg"/>'
  const W = 720, H = 360, pad = 50, colors = { off: '#ef4444', on: '#22c55e' }
  const by = {}
  for (const r of runs) (by[r.arm] ??= []).push(r.promptSeries ?? [])
  const maxStep = Math.max(...runs.map(r => (r.promptSeries ?? []).length), 1)
  const maxTok = Math.max(...runs.flatMap(r => r.promptSeries ?? [0]), 1)
  const curve = series => Array.from({ length: maxStep }, (_, i) => { const v = series.map(s => s[i]).filter(x => x != null); return v.length ? mean(v) : null })
  const x = i => pad + (i / Math.max(1, maxStep - 1)) * (W - 2 * pad), y = v => H - pad - (v / maxTok) * (H - 2 * pad)
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="sans-serif" font-size="12"><rect width="${W}" height="${H}" fill="#fff"/>`
  svg += `<line x1="${pad}" y1="${H - pad}" x2="${W - pad}" y2="${H - pad}" stroke="#999"/><line x1="${pad}" y1="${pad}" x2="${pad}" y2="${H - pad}" stroke="#999"/>`
  svg += `<text x="${W / 2}" y="${H - 12}" text-anchor="middle">model step</text><text x="14" y="${H / 2}" transform="rotate(-90 14 ${H / 2})" text-anchor="middle">context tokens (mean)</text><text x="${pad - 6}" y="${pad + 4}" text-anchor="end">${Math.round(maxTok / 1000)}k</text>`
  let ly = 24
  for (const [arm, series] of Object.entries(by)) {
    const pts = curve(series).map((v, i) => v == null ? null : `${x(i).toFixed(1)},${y(v).toFixed(1)}`).filter(Boolean)
    const c = colors[arm] ?? '#3b82f6'
    svg += `<polyline fill="none" stroke="${c}" stroke-width="2.5" points="${pts.join(' ')}"/><text x="${W - pad - 120}" y="${ly}" fill="${c}">■ ${arm} (n=${series.length})</text>`; ly += 18
  }
  return svg + '</svg>'
}
