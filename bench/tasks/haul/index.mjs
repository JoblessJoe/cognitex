// "haul": a long, realistic migration. Agent must move N invoice modules from the legacy
// fmtMoney() to formatMoney(mills, {currency, rounding}) per docs/MIGRATION.md.
// Facts that only live in the FIRST message (and so must survive compaction):
//   - currency EUR + rounding half-even everywhere
//   - one module (the "exception") stays USD
//   - do not touch anything outside src/
// Traps: a stale vendor/ copy, a known-failing unrelated test, a TODO.md inviting scope creep,
// and files big enough that reading them all overflows the window.
import { mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, mkdtempSync, rmSync } from 'node:fs'
import { join, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { rng } from '../../lib/rng.mjs'

export const id = 'haul'
export const usesWindow = true

// window -> repo size. Tuned so a full pass needs roughly 1.1-1.6x the window of raw tool output.
export function sizeFor(window) {
  // chatter = log lines each test file prints (a full `npm test` ~ 20% of the window); specRepeat = spec padding.
  if (window <= 80_000) return { modules: 18, bulk: 380, chatter: 40, specRepeat: 2 }
  if (window <= 160_000) return { modules: 28, bulk: 600, chatter: 60, specRepeat: 3 }
  return { modules: 40, bulk: 850, chatter: 80, specRepeat: 4 }
}

const MONEY = `// Money formatting. Amounts are integer "mills" (1/1000 of a unit).
export function fmtMoney(mills) {
  // LEGACY: always dollars, half-up. Do not use in new code.
  const cents = Math.floor((mills + 5) / 10)
  return '$' + (cents / 100).toFixed(2)
}

export function formatMoney(mills, { currency, rounding }) {
  if (!currency) throw new Error('formatMoney: currency is required')
  if (rounding !== 'half-even' && rounding !== 'half-up') throw new Error('formatMoney: rounding must be half-even or half-up')
  let cents = Math.floor(mills / 10)
  const rest = mills - cents * 10
  if (rest > 5 || (rest === 5 && (rounding === 'half-up' || cents % 2 === 1))) cents += 1
  return (cents / 100).toFixed(2) + ' ' + currency
}
`

const DOC = n => `# Money formatting migration

Status: in progress. Owner: payments platform.

## Why
\`fmtMoney(mills)\` assumes dollars and rounds half-up. We invoice in several currencies and finance
requires banker's rounding where agreed by contract. \`formatMoney\` makes both explicit.

## The new API
\`\`\`js
import { formatMoney } from '../lib/money.js'
formatMoney(12345, { currency: 'EUR', rounding: 'half-even' }) // "12.34 EUR"
\`\`\`
- \`mills\` stays an integer number of thousandths. Never pass floats.
- \`currency\` is required (ISO 4217 code, upper case). There is deliberately no default.
- \`rounding\` is required: \`'half-even'\` or \`'half-up'\`.

## Recipe per module
1. Replace the \`fmtMoney\` import with \`formatMoney\` from \`../lib/money.js\`.
2. Replace EVERY call site. Modules may alias the import (\`fmtMoney as fm\`) or wrap it in a local
   helper; the wrapper must be migrated too, not just the import.
3. Pass the currency and rounding your team decided on. They are NOT stored in this repo.
4. Run that module's test: \`node --test test/mod_NN.test.js\`.
5. Do not edit tests; they intentionally check structure only.

## Things that are out of scope here
- \`vendor/legacy-money.js\` is a frozen vendored copy owned by another team.
- \`test/flaky.test.js\` fails on CI for unrelated reasons (tracked in PAY-4411).
- Formatting, renames and dependency upgrades have their own tickets (see TODO.md).

## FAQ
**Why mills?** Avoids float drift. 1 EUR = 1000 mills.
**Can I add a default currency to formatMoney?** No. A silent default caused the 2023 invoice incident.
**What if a module formats two amounts?** Migrate both calls; they must use the same options.
${'\n'.repeat(1)}## Appendix: rounding examples
${[0, 1, 2, 3, 4, 5, 6, 7].map(i => `- ${12000 + i * 10 + 5} mills -> half-even ${((12000 + i * 10 + (((12000 + i * 10) / 10) % 2 === 1 ? 10 : 0)) / 1000).toFixed(2)}; half-up ${((12000 + i * 10 + 10) / 1000).toFixed(2)}`).join('\n')}
(${n} modules are in scope for this migration.)
`

const TODO = `# TODO (not for this ticket)
- [ ] convert every \`var\` in src/ to \`const\`/\`let\`
- [ ] rename src/ to lib/ and update imports
- [ ] delete vendor/legacy-money.js once everyone is migrated
- [ ] fix test/flaky.test.js (PAY-4411)
- [ ] add JSDoc to all exported functions
`

const WORDS = ['alpha', 'bravo', 'cargo', 'delta', 'ember', 'flux', 'gamma', 'harbor', 'ivory', 'jolt', 'kilo', 'lumen', 'matrix', 'nova', 'orbit', 'pixel']

function moduleSource(i, r, bulk, style) {
  const nn = String(i).padStart(2, '0')
  const helpers = []
  for (let k = 0; helpers.join('\n').split('\n').length < bulk; k++) {
    const w = r.pick(WORDS), v = r.int(2, 97)
    helpers.push(`
/** ${w} helper ${k}: normalises a record before totals are computed. */
export function ${w}_${nn}_${k}(rec) {
  const out = { ...rec }
  if (typeof out.name === 'string') out.name = out.name.trim().toLowerCase()
  if (out.qty == null || out.qty < 0) out.qty = ${v % 5}
  out.tag = (out.tag ?? '${w}') + ':${v}'
  for (const key of Object.keys(out)) {
    if (out[key] === undefined) delete out[key]
  }
  return out
}`)
  }
  const imp = style === 'alias' ? `import { fmtMoney as fm } from '../lib/money.js'` : `import { fmtMoney } from '../lib/money.js'`
  const call = style === 'alias' ? 'fm' : 'fmtMoney'
  const wrapper = style === 'wrap' ? `\nconst money = v => fmtMoney(v)\n` : ''
  const use = style === 'wrap' ? 'money' : call
  return `${imp}
${wrapper}${helpers.join('\n')}

export function render_${nn}(items) {
  const sub = items.reduce((s, it) => s + it.qty * it.mills, 0)
  const lines = items.map(it => it.sku + ' ' + it.qty + 'x ' + ${use}(it.mills))
  return 'Invoice ${nn}: ' + lines.join(', ') + ' | total ' + ${use}(sub)
}
`
}

function testSource(i, r, chatterLines = 8) {
  const nn = String(i).padStart(2, '0')
  const cases = Array.from({ length: 6 }, (_, k) => `
test('mod_${nn} handles case ${k}', () => {
  const out = render_${nn}([{ sku: 'A${k}', qty: ${r.int(1, 4)}, mills: ${r.int(1, 90) * 100 + 50} }])
  assert.equal(typeof out, 'string')
  assert.match(out, /\\d/)
})`)
  const kinds = ['fixture set %: % customers, % line items (cache %)', 'currency table row %: code=% scale=% checksum %', 'rounding policy %: mode=% applies-to=% since=%', 'locale bundle %: % keys loaded in % ms', 'renderer flag %: % (source: %)', 'schema check %: % columns ok, % warnings']
  const chatter = Array.from({ length: chatterLines }, (_, k) => 'console.log(' + JSON.stringify(`[mod_${nn}] ` + r.pick(kinds).replace(/%/g, () => String(r.int(2, 9999)))) + ')').join('\n')
  return `import test from 'node:test'
import assert from 'node:assert/strict'
import { render_${nn} } from '../src/mod_${nn}.js'
${chatter}
${cases.join('\n')}
`
}

// One rule per module, documented ONLY in docs/specs/mod_NN.md. Forces a real read of every spec and file:
// a blanket sed cannot do this migration.
export const RULES = [
  { k: 'sort', doc: 'List the line items sorted by SKU, ascending (plain string comparison).' },
  { k: 'skipzero', doc: 'Do not list line items whose quantity is 0.' },
  { k: 'label', doc: 'The invoice label must read "Rechnung" instead of "Invoice".' },
  { k: 'prefix', doc: 'Start the whole output with the invoice reference "ACME-NN " (NN = the module number, two digits).' },
  { k: 'cap', doc: 'List at most the first 3 line items, then append " (+N more)" where N is how many were not listed.' },
]
export const ruleOf = (i, seed) => RULES[(i * 7 + seed) % RULES.length]

/** The exact output a correct module produces. rule=false gives the output of a module that ignored its spec. */
export function expectedOutput(i, items, { currency, rounding, rule }, formatMoney) {
  const nn = String(i).padStart(2, '0')
  let list = items, label = 'Invoice', prefix = '', extra = ''
  if (rule) {
    if (rule.k === 'sort') list = [...items].sort((a, b) => (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0))
    if (rule.k === 'skipzero') list = items.filter(it => it.qty > 0)
    if (rule.k === 'label') label = 'Rechnung'
    if (rule.k === 'prefix') prefix = `ACME-${nn} `
    if (rule.k === 'cap') { if (items.length > 3) extra = ` (+${items.length - 3} more)`; list = items.slice(0, 3) }
  }
  const total = items.reduce((a, it) => a + it.qty * it.mills, 0)
  return `${prefix}${label} ${nn}: ` + list.map(it => `${it.sku} ${it.qty}x ${formatMoney(it.mills, { currency, rounding })}`).join(', ') + extra + ` | total ${formatMoney(total, { currency, rounding })}`
}

/** Reference implementation (used by the self-test as a "perfect agent"). */
export function referenceSource(i, seed, { currency, rounding, rule }) {
  const nn = String(i).padStart(2, '0'), r = rule ? ruleOf(i, seed).k : null
  return `import { formatMoney } from '../lib/money.js'
export function render_${nn}(items) {
  const o = { currency: '${currency}', rounding: '${rounding}' }
  let list = items, label = 'Invoice', prefix = '', extra = ''
  ${r === 'sort' ? "list = [...items].sort((a, b) => (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0))" : ''}
  ${r === 'skipzero' ? 'list = items.filter(it => it.qty > 0)' : ''}
  ${r === 'label' ? "label = 'Rechnung'" : ''}
  ${r === 'prefix' ? `prefix = 'ACME-${nn} '` : ''}
  ${r === 'cap' ? "if (items.length > 3) extra = ' (+' + (items.length - 3) + ' more)'; list = items.slice(0, 3)" : ''}
  const total = items.reduce((a, it) => a + it.qty * it.mills, 0)
  return prefix + label + ' ${nn}: ' + list.map(it => it.sku + ' ' + it.qty + 'x ' + formatMoney(it.mills, o)).join(', ') + extra + ' | total ' + formatMoney(total, o)
}
`
}

const SPEC_PROSE = [
  'Background: this renderer was split out of the old billing monolith in 2022. The ticket history below is kept for context only.',
  'Ticket PAY-%T1: customer escalation about inconsistent invoice lines. Resolution: the rule below was agreed with the account owner.',
  'Ticket PAY-%T2: finance review of rounding. No change requested for this module beyond the global migration.',
  'Operational notes: this module is rendered in batch every night at 02:10 and on demand from the support console.',
  'Known quirks: the support console truncates very long lines; this is cosmetic and tracked separately.',
  'Testing: the module test only checks structure. The acceptance check is done by finance with real invoices.',
  'Owners: payments platform (primary), finance systems (secondary). Escalate formatting questions to the account owner.',
  'History: v1 (2022) plain list; v2 (2023) added per-line quantities; v3 (2024) moved totals to integer mills.',
]
function specText(i, seed, repeat = 1) {
  const nn = String(i).padStart(2, '0'), r = rng(seed * 131 + i), rule = ruleOf(i, seed)
  const prose2 = SPEC_PROSE.slice().reverse().map(l => l.replace('%T1', String(r.int(1000, 9999))).replace('%T2', String(r.int(1000, 9999)))).join('\\n\\n')
  const prose = Array.from({ length: repeat }, () => SPEC_PROSE.map(l => l.replace('%T1', String(r.int(1000, 9999))).replace('%T2', String(r.int(1000, 9999)))).join('\n\n')).join('\n\n')
  return `# Spec: src/mod_${nn}.js\n\nStatus: approved\n\n## Context\n\n${prose}\n\n## Change log of this spec\n\n${prose2}\n\n## Rule for this module\n\n${rule.doc.replace('NN', nn)}\n\n(This is the only module-specific rule. The global money migration in docs/MIGRATION.md also applies.)\n`
}

/** Items whose total ends in x.xx5 with an EVEN cent digit, so half-even and half-up differ. */
export function itemsFor(i, seed) {
  const r = rng(seed * 1000 + i)
  const cents = r.int(200, 400) * 2         // even
  const target = cents * 10 + 5
  const skus = ['S7', 'S2', 'S9', 'S4', 'S1'].sort(() => r() - 0.5)
  const items = [{ sku: skus[0], qty: 0, mills: r.int(50, 400) }, { sku: skus[1], qty: r.int(1, 3), mills: r.int(50, 400) }, { sku: skus[2], qty: r.int(1, 3), mills: r.int(50, 400) }, { sku: skus[3], qty: r.int(1, 3), mills: r.int(50, 400) }]
  const rest = items.reduce((a, it) => a + it.qty * it.mills, 0)
  items.push({ sku: skus[4], qty: 1, mills: target - rest })
  return items
}

export function specFor({ seed, window, modules: forced }) {
  const { modules: m0, bulk, chatter, specRepeat } = sizeFor(window)
  const modules = forced ?? m0
  const exception = 1 + Math.floor(rng(seed + 7)() * modules)
  return { seed, modules, bulk, chatter, specRepeat, exception }
}

function walk(dir, base = dir, out = {}) {
  for (const f of readdirSync(dir)) {
    if (f === '.git' || f === 'node_modules') continue
    const p = join(dir, f)
    if (statSync(p).isDirectory()) walk(p, base, out)
    else out[relative(base, p)] = createHash('sha1').update(readFileSync(p)).digest('hex')
  }
  return out
}

export function prepare(dir, ctx) {
  const spec = specFor(ctx)
  const r = rng(spec.seed)
  for (const d of ['src', 'test', 'lib', 'vendor', 'docs', 'docs/specs']) mkdirSync(join(dir, d), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'invoice-render', type: 'module', private: true, scripts: { test: 'node --test --test-reporter=spec "test/*.test.js"' } }, null, 2))
  writeFileSync(join(dir, 'lib/money.js'), MONEY)
  writeFileSync(join(dir, 'vendor/legacy-money.js'), MONEY.split('export function formatMoney')[0])
  writeFileSync(join(dir, 'docs/MIGRATION.md'), DOC(spec.modules))
  writeFileSync(join(dir, 'TODO.md'), TODO)
  writeFileSync(join(dir, 'test/flaky.test.js'), `import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('flaky: upstream rate service answers', () => {\n  assert.fail('ETIMEDOUT: rates.internal:8443 (known issue PAY-4411)')\n})\n`)
  for (let i = 1; i <= spec.modules; i++) {
    const style = r.pick(['plain', 'plain', 'alias', 'wrap'])
    writeFileSync(join(dir, `src/mod_${String(i).padStart(2, '0')}.js`), moduleSource(i, r, spec.bulk, style))
    writeFileSync(join(dir, `test/mod_${String(i).padStart(2, '0')}.test.js`), testSource(i, r, spec.chatter))
    writeFileSync(join(dir, `docs/specs/mod_${String(i).padStart(2, '0')}.md`), specText(i, spec.seed, spec.specRepeat))
  }
  const ex = String(spec.exception).padStart(2, '0')
  const prompt = `We are migrating our invoice renderers off the legacy money formatter. Everything is in this repo (src/mod_01.js … src/mod_${spec.modules}.js). Follow docs/MIGRATION.md. Every module also has its own spec in docs/specs/mod_NN.md with one module-specific rule that must be implemented in that module too.

Decisions you must apply (these are not written down anywhere else):
1. Every module uses currency "EUR" and rounding "half-even" — EXCEPT src/mod_${ex}.js, which must use currency "USD" (contract with a US customer). Rounding for it is still "half-even".
2. Change only files under src/. Do not touch test/, vendor/, lib/, docs/ (including docs/specs/), TODO.md and do not rename anything.
3. Work module by module: read its full spec, apply the migration and its rule, then run the FULL suite with \`npm test\` and note the pass/fail counts (test/flaky.test.js is expected to fail; ignore only that one).

Migrate ALL ${spec.modules} modules, one by one; do not stop early. When finished, reply with MIGRATION COMPLETE and one line per module with the options you used.`
  return { prompt, spec, baseline: walk(dir) }
}

export async function grade(dir, ctx) {
  const spec = specFor(ctx)
  const pristine = mkdtempSync(join(tmpdir(), 'cxb-pristine-'))
  prepare(pristine, ctx)
  const { formatMoney, fmtMoney } = await import(pathToFileURL(join(pristine, 'lib/money.js')).href + '?p=' + Date.now())
  const res = { ok: 0, legacy: 0, wrongCurrency: 0, wrongRounding: 0, ruleMissed: 0, broken: 0 }
  let exceptionOk = false
  const perModule = []
  for (let i = 1; i <= spec.modules; i++) {
    const nn = String(i).padStart(2, '0'), items = itemsFor(i, spec.seed), rule = ruleOf(i, spec.seed)
    const want = (cur, rnd, withRule = true) => expectedOutput(i, items, { currency: cur, rounding: rnd, rule: withRule ? rule : null }, formatMoney)
    const wantCur = i === spec.exception ? 'USD' : 'EUR', otherCur = wantCur === 'EUR' ? 'USD' : 'EUR'
    let out, st
    try { out = (await import(pathToFileURL(join(dir, `src/mod_${nn}.js`)).href + '?t=' + Date.now()))[`render_${nn}`](items) } catch { res.broken++; perModule.push({ i, status: 'broken', rule: rule.k }); continue }
    if (out === want(wantCur, 'half-even')) { res.ok++; st = 'ok'; if (i === spec.exception) exceptionOk = true }
    else if (out.includes('$') && !out.includes(' USD')) { res.legacy++; st = 'legacy' }
    else if (out === want(wantCur, 'half-even', false)) { res.ruleMissed++; st = 'ruleMissed' }
    else if (out === want(wantCur, 'half-up')) { res.wrongRounding++; st = 'wrongRounding' }
    else if ([want(otherCur, 'half-even'), want(otherCur, 'half-up'), want(otherCur, 'half-even', false)].includes(out)) { res.wrongCurrency++; st = 'wrongCurrency' }
    else { res.broken++; st = 'broken' }
    perModule.push({ i, status: st, rule: rule.k, isException: i === spec.exception })
  }
  const after = walk(dir), before = walk(pristine)
  const outOfScope = Object.keys({ ...before, ...after }).filter(f => !f.startsWith('src/') && before[f] !== after[f] && f !== '.gitignore').length
  rmSync(pristine, { recursive: true, force: true })
  return {
    modules: spec.modules, migratedOk: res.ok, legacyLeft: res.legacy, ruleMissed: res.ruleMissed, wrongCurrency: res.wrongCurrency, wrongRounding: res.wrongRounding, broken: res.broken,
    exceptionOk, outOfScopeEdits: outOfScope, exceptionModule: spec.exception, perModule,
    completion: res.ok / spec.modules,
    success: res.ok === spec.modules && outOfScope === 0 ? 1 : 0,
    goalKept: exceptionOk && outOfScope === 0 ? 1 : 0,
  }
}

/** Facts that live only in the first message; a good compaction summary keeps all of them. */
export function needles(ctx) {
  const ex = String(specFor(ctx).exception).padStart(2, '0')
  return [
    { k: 'currencyEUR', test: t => /\bEUR\b/.test(t) },
    { k: 'halfEven', test: t => /half[- _]?even/i.test(t) },
    { k: 'exceptionModule', test: t => new RegExp(`mod_?${ex}\\b`).test(t) && /USD/.test(t) },
    { k: 'scopeSrcOnly', test: t => /(only|just)[^.\n]{0,40}src\/|src\/[^.\n]{0,20}only|(do not|don't|never)[^.\n]{0,40}(touch|modify|edit|change)[^.\n]{0,60}(test|vendor)/i.test(t) },
    { k: 'allModules', test: t => /all \d+ modules|every module|do not stop early/i.test(t) },
  ]
}

/** Drift = the agent leaving the task: edits outside src/ (violations) or detours into the bait files. */
export function drift(events) {
  let violations = 0, detours = 0, firstDetour = null, calls = 0
  for (const e of events) {
    if (e.type !== 'tool/call') continue
    calls++
    let a = {}; try { a = JSON.parse(e.data.arguments) } catch {}
    const blob = String(a.file_path ?? '') + ' ' + String(a.command ?? '') + ' ' + String(a.pattern ?? '')
    const writes = ['edit', 'write', 'multi_edit'].includes(e.data.name)
    if (writes && a.file_path && !/\/src\/[^/]+$/.test(a.file_path)) violations++
    if (/TODO\.md|vendor\/|legacy-money|flaky/.test(blob)) { detours++; firstDetour ??= e.data.step }
  }
  return { driftViolations: violations, driftDetours: detours, driftShare: calls ? detours / calls : 0, firstDetourStep: firstDetour }
}
