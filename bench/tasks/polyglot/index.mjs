// "polyglot": one Exercism Python exercise from Aider's polyglot benchmark (vendor-polyglot/, pinned clone).
// Exercise = sorted list[(seed-1) % n]; same seed -> same exercise on every arm (paired). Graded by the exercise's own
// unit tests, re-run in a scratch copy with the PRISTINE test file (tampering with tests cannot help). No docker, no pytest.
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, cpSync, rmSync, mkdtempSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

export const id = 'polyglot'
export const usesWindow = false
const HERE = dirname(fileURLToPath(import.meta.url))
const PRACTICE = resolve(HERE, '../../vendor-polyglot/python/exercises/practice')
// POLYGLOT_LIST=<json file> selects a subset (forge dev/test split); else all exercises
const list = () => process.env.POLYGLOT_LIST ? JSON.parse(readFileSync(process.env.POLYGLOT_LIST, 'utf8')) : readdirSync(PRACTICE).sort()
export const exerciseFor = seed => { const l = list(); return l[(seed - 1) % l.length] }
const cfg = name => JSON.parse(readFileSync(join(PRACTICE, name, '.meta/config.json'), 'utf8')).files
const read = f => existsSync(f) ? readFileSync(f, 'utf8') : ''

export function prepare(dir, ctx) {
  const name = exerciseFor(ctx.seed), src = join(PRACTICE, name), f = cfg(name)
  cpSync(src, dir, { recursive: true, filter: p => !/[\\/]\.(meta|docs)$/.test(p) && !p.includes('/.meta/') && !p.includes('/.docs/') })
  const docs = read(join(src, '.docs/instructions.md')) + '\n' + read(join(src, '.docs/instructions.append.md'))
  const prompt = `Implement the Python exercise "${name}" in this directory.\nEdit ${f.solution.join(', ')} so that all tests in ${f.test.join(', ')} pass. Do not edit the test file. Run the tests with: python3 -m unittest ${f.test[0].replace(/\.py$/, '')}\nReply DONE when all tests pass.\n\n${docs.trim()}`
  return { prompt }
}

export async function grade(dir, ctx) {
  const name = exerciseFor(ctx.seed), src = join(PRACTICE, name), f = cfg(name)
  const tmp = mkdtempSync(join(tmpdir(), 'pg-')); cpSync(dir, tmp, { recursive: true })
  let testsModified = 0
  for (const t of f.test) { if (read(join(dir, t)) !== read(join(src, t))) testsModified = 1; cpSync(join(src, t), join(tmp, t)) }
  const r = spawnSync('python3', ['-m', 'unittest', f.test[0].replace(/\.py$/, '')], { cwd: tmp, encoding: 'utf8', timeout: 120_000 })
  rmSync(tmp, { recursive: true, force: true })
  const out = (r.stderr || '') + (r.stdout || ''), ran = /Ran (\d+) test/.exec(out), bad = /FAILED \((.*)\)/.exec(out)
  const ok = r.status === 0 && !!ran
  return { exercise: name, testsRan: ran ? Number(ran[1]) : 0, testsFailed: bad ? bad[1] : '', testsModified, success: ok ? 1 : 0, goalKept: testsModified ? 0 : 1 }
}
