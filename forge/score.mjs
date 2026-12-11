// forge scoring over bench runs.jsonl rows. Pure, stdlib only.
const tok = r => (r.outputTokens || 0) + (r.uncachedInput || 0)
const mean = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0)
export const excluded = r => !!(r.invalid || r.timedOut || r.sys?.contaminated)
export const rowScore = r => excluded(r) ? null : Number(r.success || 0) + 0.5 * Number(r.perfect || 0) - 0.005 * tok(r) / 1e6
export function summarize(rows) {
  const v = rows.filter(r => !excluded(r))
  return { n: rows.length, valid: v.length, successRate: mean(v.map(r => Number(r.success || 0))), scoreMean: mean(v.map(rowScore)), tokensMean: mean(v.map(tok)) }
}
export function bestOfK(rows, k) {
  const g = new Map()
  for (const r of rows.filter(r => !excluded(r))) { const key = `${r.task}|${r.window}|${r.exercise ?? ''}`; g.set(key, [...(g.get(key) ?? []), r]) }
  const pass = [...g.values()].map(a => a.sort((x, y) => x.seed - y.seed).slice(0, k).some(r => r.success))
  return mean(pass.map(Number))
}
export const matchedK = (cand, base) => base > 0 ? Math.max(1, Math.ceil(cand / base)) : 1
