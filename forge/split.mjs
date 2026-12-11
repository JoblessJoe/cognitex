#!/usr/bin/env node
// node forge/split.mjs <calibration runs.jsonl> [--min 0.2] [--max 0.8]
// Keeps exercises whose baseline pass rate is mixed (min..max), splits ~2/3 dev, ~1/3 test (stable hash), writes forge/dev.json + forge/test.json.
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rowScore } from './score.mjs'
export function split(rows, min = 0.2, max = 0.8) {
  const by = {}
  for (const r of rows) if (r.exercise && rowScore(r) !== null) (by[r.exercise] ??= []).push(Number(r.success || 0))
  const keep = Object.entries(by).filter(([, a]) => { const m = a.reduce((x, y) => x + y, 0) / a.length; return m >= min && m <= max }).map(([n]) => n).sort()
  const isTest = n => parseInt(createHash('sha1').update(n).digest('hex').slice(0, 8), 16) % 3 === 0
  return { dev: keep.filter(n => !isTest(n)), test: keep.filter(isTest), rates: Object.fromEntries(Object.entries(by).map(([n, a]) => [n, a.reduce((x, y) => x + y, 0) / a.length])) }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [f, ...o] = process.argv.slice(2), opt = (k, d) => { const i = o.indexOf(`--${k}`); return i < 0 ? d : Number(o[i + 1]) }
  const rows = readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => r.arm === 'baseline')
  const s = split(rows, opt('min', 0.2), opt('max', 0.8)), dir = dirname(fileURLToPath(import.meta.url))
  writeFileSync(join(dir, 'dev.json'), JSON.stringify(s.dev)); writeFileSync(join(dir, 'test.json'), JSON.stringify(s.test))
  console.log(`dev ${s.dev.length}, test ${s.test.length}, of ${Object.keys(s.rates).length} exercises`)
}
