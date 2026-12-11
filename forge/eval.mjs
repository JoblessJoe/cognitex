#!/usr/bin/env node
// env POLYGLOT_LIST=<json> picks the exercise subset (dev.json / test.json).
// forge eval <candidate-dir> [--tasks repeat,trap] [--seeds 3] [--name X] [--dry] [-- extra bench args]
// Runs baseline + candidate through bench.mjs (resume-safe via runs.jsonl), then prints scores + best-of-k control.
import { spawnSync } from 'node:child_process'
import { readFileSync, existsSync, writeFileSync } from 'node:fs'
import { resolve, join, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { summarize, bestOfK, matchedK } from './score.mjs'
import { gate } from './gate.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const [cand, ...rest] = process.argv.slice(2)
if (!cand) { console.log('usage: node forge/eval.mjs <candidate-dir> [--tasks a,b] [--seeds N] [--name X] [--dry] [-- bench args]'); process.exit(1) }
const sep = rest.indexOf('--'), own = sep < 0 ? rest : rest.slice(0, sep), extra = sep < 0 ? [] : rest.slice(sep + 1)
const opt = (k, d) => { const i = own.indexOf(`--${k}`); return i < 0 ? d : own[i + 1] }
const armFile = resolve(cand, 'arm.json'), arm = basename(resolve(cand))   // arm name = candidate dir name, so name the arm.json copy accordingly
const tasks = opt('tasks', 'repeat,trap'), seeds = opt('seeds', '3'), name = opt('name', `forge-${arm}-${createHash('sha1').update(readFileSync(armFile)).digest('hex').slice(0, 6)}`)   // arm.json hash in the name: an edited candidate never resumes stale rows
const copy = join(resolve(cand), `${arm}.json`); writeFileSync(copy, readFileSync(armFile))
const args = ['bench/bench.mjs', 'run', '--tasks', tasks, '--seeds', seeds, '--name', name, '--arms', `baseline,${arm}`, '--arm-file', copy, ...extra]
console.log('node', args.join(' '))
if (!own.includes('--dry')) { const r = spawnSync('node', args, { cwd: ROOT, stdio: 'inherit' }); if (r.status) process.exit(r.status) }
const f = join(ROOT, 'bench/results', name, 'runs.jsonl')
if (!existsSync(f)) process.exit(0)
const rows = readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
const base = rows.filter(r => r.arm === 'baseline'), c = rows.filter(r => r.arm === arm)
const sb = summarize(base), sc = summarize(c), k = matchedK(sc.tokensMean, sb.tokensMean)
console.log('gate:', gate(base, c))
console.log({ baseline: sb, candidate: sc, delta: sc.scoreMean - sb.scoreMean, control: { k, baselineBestOfK: bestOfK(base, k), candidatePass1: sc.successRate } })
