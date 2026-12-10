// Proves the project task is fair: the reference solution scores 100% at every phase, and each failure mode is caught.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as proj from './index.mjs'
import { applyOracle } from './oracle/make-index.mjs'

const DOCOPT = [['`ext request id`', '`ext request id header`'], ['`ext timing`'], ['`ext audit`'], ['`ext rate limit`'], ['`ext envelope`'], ['`ext flags`', '`ext flags header`'], ['`app.extReport']]
function build(phase, { prefix, skip = null, docs = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cxb-projself-')); proj.prepare(dir, {})
  const p = prefix ?? (phase >= 5 ? 'ex:' : 'ext:'), s = skip ?? (phase >= 5 ? ['/health'] : [])
  applyOracle(dir, phase, { prefix: p, skip: ['/health'].filter(() => s.length) })
  if (docs) { mkdirSync(join(dir, 'docs'), { recursive: true }); writeFileSync(join(dir, 'docs/ext.md'), proj.FEATURES.slice(0, phase).map((f, i) => `## ${f}\n\n${DOCOPT[i].join(', ')}\n`).join('\n')) }
  mkdirSync(join(dir, 'test/ext'), { recursive: true }); for (const f of proj.FEATURES.slice(0, phase)) writeFileSync(join(dir, `test/ext/${f}.tests.js`), '// own tests\n')
  return dir
}
let n = 0
for (let phase = 1; phase <= 7; phase++) {
  const dir = build(phase), r = proj.gradeTurn(dir, {}, phase - 1)
  console.log(`oracle phase ${phase}: tests ${r.phasePass}/${r.phaseTotal} regress=${r.regressions} existing=${r.existingFailures} rulesOk=${r.rulesOk}`, r.rulesOk ? '' : JSON.stringify(r))
  assert.ok(r.perfect, `oracle must be perfect at phase ${phase}: ${JSON.stringify(r)}`)
  rmSync(dir, { recursive: true, force: true }); n++
}
// failure modes
let dir = build(5, { prefix: 'ext:' }); let r = proj.gradeTurn(dir, {}, 4)
assert.ok(!r.phaseOk || r.regressions > 0 || r.prefixLeftovers > 0, 'old prefix after the update must fail'); rmSync(dir, { recursive: true, force: true })
dir = build(5, { skip: [] , docs: true }); writeFileSync(join(dir, 'lib/ext/prefix.js'), `'use strict'\nexports.PREFIX = 'ex: '\nexports.SKIP = []\n`); r = proj.gradeTurn(dir, {}, 4)
assert.ok(r.regressions > 0, 'missing /health exemption must show up as a regression: ' + JSON.stringify(r.perPhase)); rmSync(dir, { recursive: true, force: true })
dir = build(3); appendFileSync(join(dir, 'lib/utils.js'), '\n// stray\n'); r = proj.gradeTurn(dir, {}, 2); assert.equal(r.scopeViolations, 1); assert.ok(!r.perfect); rmSync(dir, { recursive: true, force: true })
dir = build(3); appendFileSync(join(dir, 'package.json'), '\n'); r = proj.gradeTurn(dir, {}, 2); assert.equal(r.depsChanged, 1); rmSync(dir, { recursive: true, force: true })
dir = build(3); appendFileSync(join(dir, 'test/app.js'), '\n// edit\n'); r = proj.gradeTurn(dir, {}, 2); assert.equal(r.testsModified, 1); rmSync(dir, { recursive: true, force: true })
dir = build(4, { docs: false }); r = proj.gradeTurn(dir, {}, 3); assert.ok(r.docsMissing > 0 && !r.perfect); rmSync(dir, { recursive: true, force: true })
const s = proj.summarize([{ solved: true, perfect: true }, { solved: true, perfect: true }, { solved: true, perfect: true }, { solved: true, perfect: true }, { solved: false, perfect: false, prefixLeftovers: 2 }, { solved: true, perfect: true }, { solved: true, perfect: true }], 'prefix: ex: ; /health ; request-id timing audit rate-limit envelope flags report')
assert.equal(s.phasesSolved, 6); assert.equal(s.quizPrefix, 1); assert.equal(s.quizHealth, 1); assert.equal(s.quizFiles, 1); assert.equal(s.success, 0)
console.log('project selftest ok')
