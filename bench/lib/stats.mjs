import { rng } from './rng.mjs'
export const mean = a => a.reduce((s, x) => s + x, 0) / (a.length || 1)
export const sd = a => { const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, a.length - 1)) }
/**
 * Paired bootstrap of the relative change (on vs off), 95% CI.
 * pairs: [[off, on], ...] — same task/window/seed in both arms.
 */
export function pairedDelta(pairs, iters = 4000) {
  if (!pairs.length) return null
  const rel = ps => { const o = mean(ps.map(p => p[0])); return o === 0 ? NaN : (mean(ps.map(p => p[1])) - o) / o }
  const r = rng(12345), est = rel(pairs), boots = []
  for (let i = 0; i < iters; i++) boots.push(rel(Array.from(pairs, () => pairs[Math.floor(r() * pairs.length)])))
  boots.sort((a, b) => a - b)
  const ok = boots.filter(x => !Number.isNaN(x))
  return { n: pairs.length, off: mean(pairs.map(p => p[0])), on: mean(pairs.map(p => p[1])), rel: est, lo: ok[Math.floor(ok.length * 0.025)], hi: ok[Math.ceil(ok.length * 0.975) - 1] }
}
