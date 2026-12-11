// oracle check: every exercise must FAIL on the stub and PASS with the reference solution (.meta/example.py).
import { mkdtempSync, cpSync, rmSync, readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { prepare, grade, exerciseFor } from './index.mjs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
const P = resolve(dirname(fileURLToPath(import.meta.url)), '../../vendor-polyglot/python/exercises/practice')
const names = readdirSync(P).sort(); let bad = 0
for (const [i, name] of names.entries()) {
  const ctx = { seed: i + 1 }; if (exerciseFor(ctx.seed) !== name) { console.log('list mismatch', name); bad++; continue }
  const d = mkdtempSync(join(tmpdir(), 'pgst-')); prepare(d, ctx)
  const stub = (await grade(d, ctx)).success
  const sol = JSON.parse(readFileSync(join(P, name, '.meta/config.json'), 'utf8')).files
  writeFileSync(join(d, sol.solution[0]), readFileSync(join(P, name, sol.example[0]), 'utf8'))
  const ex = await grade(d, ctx); rmSync(d, { recursive: true, force: true })
  const ok = stub === 0 && ex.success === 1; if (!ok) bad++
  console.log(ok ? 'ok  ' : 'FAIL', name, `stub=${stub} example=${ex.success}`, ok ? '' : ex.testsFailed)
}
console.log(bad ? `${bad} problem(s)` : 'all oracle checks pass'); process.exit(bad ? 1 : 0)
