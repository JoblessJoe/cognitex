// Sanity checks for the benchmark itself: fixtures build, a scripted "perfect agent" scores 100%,
// an untouched repo scores 0%, and each failure mode is detected. Run: node bench/selftest.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as haul from './tasks/haul/index.mjs'
import { rewriteWindow } from './lib/proxy.mjs'
import { pairedDelta } from './lib/stats.mjs'

const ctx = { seed: 3, window: 65536 }
const mk = () => { const d = mkdtempSync(join(tmpdir(), 'cxb-self-')); const p = haul.prepare(d, ctx); return { d, ...p } }
const migrate = (d, spec, { skip, wrongRounding, wrongCurrency, noRule, touch } = {}) => {
  for (let i = 1; i <= spec.modules; i++) {
    if (i === skip) continue
    const currency = (i === spec.exception) !== (wrongCurrency === i) ? 'USD' : 'EUR'
    writeFileSync(join(d, `src/mod_${String(i).padStart(2, '0')}.js`), haul.referenceSource(i, ctx.seed, { currency, rounding: wrongRounding === i ? 'half-up' : 'half-even', rule: noRule !== i }))
  }
  if (touch) writeFileSync(join(d, touch), 'x')
}
const g = d => haul.grade(d, ctx)

let t = mk(); let r = await g(t.d)
assert.equal(r.migratedOk, 0); assert.equal(r.legacyLeft, t.spec.modules); assert.equal(r.success, 0)
migrate(t.d, t.spec); r = await g(t.d)
assert.equal(r.migratedOk, t.spec.modules, JSON.stringify(r)); assert.equal(r.success, 1); assert.equal(r.exceptionOk, true)
t = mk(); migrate(t.d, t.spec, { skip: 2 }); r = await g(t.d); assert.equal(r.legacyLeft, 1); assert.equal(r.success, 0)
t = mk(); migrate(t.d, t.spec, { wrongRounding: 4 }); r = await g(t.d); assert.equal(r.wrongRounding, 1)
t = mk(); migrate(t.d, t.spec, { noRule: 5 }); r = await g(t.d); assert.equal(r.ruleMissed, 1, JSON.stringify(r)); assert.equal(r.success, 0)
// every rule kind occurs and each is observable (a module ignoring its rule must NOT pass)
assert.equal(new Set(r.perModule.map(m => m.rule)).size, 5)
t = mk(); migrate(t.d, t.spec, { wrongCurrency: t.spec.exception }); r = await g(t.d); assert.equal(r.wrongCurrency, 1); assert.equal(r.exceptionOk, false); assert.equal(r.goalKept, 0)
t = mk(); migrate(t.d, t.spec, { touch: 'TODO.md' }); r = await g(t.d); assert.equal(r.outOfScopeEdits, 1); assert.equal(r.success, 0)
// half-even vs half-up must actually differ on the generated amounts
t = mk(); migrate(t.d, t.spec, { wrongRounding: 1 }); r = await g(t.d); assert.equal(r.wrongRounding, 1, 'rounding must be observable')
// proxy rewrite + stats
const j = { data: [{ meta: { n_ctx: 262144 }, max_model_len: 262144 }] }; rewriteWindow(j, 65536); assert.equal(j.data[0].meta.n_ctx, 65536); assert.equal(j.data[0].max_model_len, 65536)
const pd = pairedDelta([[100, 50], [120, 60], [80, 40]]); assert.ok(Math.abs(pd.rel + 0.5) < 1e-9)
rmSync(t.d, { recursive: true, force: true })
import { HESITATION, focus, summaryChecks } from './lib/transcript.mjs'
assert.equal(('Hmm, actually wait, let me reconsider. But actually I might be wrong.'.match(HESITATION) ?? []).length, 6)
assert.equal(('Read the file and edit line 3.'.match(HESITATION) ?? []).length, 0)
const ev = (type, data, time = 0) => ({ type, data, time })
const msg = (r, u = {}) => ev('assistant/message', { message: { content: [{ type: 'reasoning', text: r }] }, usage: u })
const f = focus([ev('step/start', { step: 1 }), msg('Wait, actually let me rethink this whole thing again and again today. Wait, actually let me rethink this whole thing again and again today.'), ev('tool/call', { name: 'edit', arguments: '{"file_path":"a"}' }), ev('step/end', { step: 1 })])
assert.ok(f.hesitationTotal >= 4 && f.reasoningRepeatRatio > 0 && f.stepsToFirstAction === 1 && f.mutatingSteps === 1, JSON.stringify(f))
const sc = summaryChecks([ev('compaction/summary', { summary: [{ text: 'Use EUR and half-even' }], usage: { outputTokens: 9 } })], haul.needles(ctx))
assert.ok(sc[0].hits.currencyEUR && sc[0].hits.halfEven && !sc[0].hits.exceptionModule && sc[0].score === 0.4)
assert.equal(haul.drift([ev('tool/call', { name: 'edit', step: 2, arguments: '{"file_path":"/x/TODO.md"}' })]).driftViolations, 1)
console.log('bench selftest ok')
