import './helpers/test-home.js'
import { COGNITEX_TEST_HOME } from './helpers/test-home.js'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { compileBashCapPattern } from '../src/config/config-parsers.js'
import { traceTarget } from '../src/debug/trace.js'
import { checkDshCompat, setDshVersionForTest } from '../src/compat/dsh-compat.js'
import { saveFullOutput } from '../src/bash-output/full-output-store.js'
import { capBashDecision } from '../src/bash-output/cap-bash-decision.js'

// ---- workstream F: files, config, compatibility ---------------------------
{
  const { mkdtempSync: mk, symlinkSync, lstatSync, writeFileSync: wf, readFileSync: rf, existsSync: ex, mkdirSync: md } = await import('node:fs')
  const { ensureDir, writeFileSafe, appendSafe } = await import('../src/infra/safe-fs.js')
  const { ledgerPath, record: rec, setLedgerMaxBytes } = await import('../src/infra/ledger.js')
  const idx = await import('../index.js')
  const mode = p => lstatSync(p).mode & 0o777
  const root = mk(join(tmpdir(), 'cognitex-f-'))

  // modes + symlink refusal
  const d = join(root, 'a', 'b'); ensureDir(d)
  assert.equal(mode(d), 0o700, 'dir 0700')
  writeFileSafe(join(d, 'f.json'), '{}'); assert.equal(mode(join(d, 'f.json')), 0o600, 'file 0600')
  appendSafe(join(d, 'l.jsonl'), 'x\n'); assert.equal(mode(join(d, 'l.jsonl')), 0o600)
  const victim = join(root, 'victim'); wf(victim, 'KEEP')
  symlinkSync(victim, join(d, 'evil'))
  assert.throws(() => writeFileSafe(join(d, 'evil'), 'pwn'), /symlink/, 'write through symlink refused')
  assert.throws(() => appendSafe(join(d, 'evil'), 'pwn'), /symlink|ELOOP/, 'append through symlink refused')
  assert.equal(rf(victim, 'utf8'), 'KEEP')
  symlinkSync(root, join(COGNITEX_TEST_HOME, 'linkdir'))
  assert.throws(() => ensureDir(join(COGNITEX_TEST_HOME, 'linkdir', 'x')), /symlink/, 'symlinked dir component under home refused')
  symlinkSync(root, join(root, 'linkdir'))

  // ledger rotation
  setLedgerMaxBytes(300)
  for (let i = 0; i < 12; i += 1) rec({ id: 'rot' }, 'nudge', { reason: 'x'.repeat(60), i })
  setLedgerMaxBytes(10 * 1024 * 1024)
  assert.ok(ex(`${ledgerPath('rot')}.1`), 'ledger rotated past the cap')
  assert.ok(lstatSync(ledgerPath('rot')).size < 1500, 'live ledger stays small')

  // output size + session caps, modes
  const s = { id: 'f-cap' }
  const saved = saveFullOutput(s, 'c1', 'A'.repeat(1000) + 'TAILMARK', { maxBytes: 100 })
  assert.equal(saved.truncated, true); assert.ok(saved.bytes <= 200)
  assert.ok(rf(saved.path, 'utf8').endsWith('TAILMARK'), 'tail kept')
  assert.equal(mode(saved.path), 0o600); assert.equal(mode(dirname(saved.path)), 0o700)
  const q = { id: 'f-quota' }
  assert.ok(saveFullOutput(q, 'a', 'x'.repeat(150), { maxBytes: 1000, sessionMaxBytes: 200 }))
  assert.equal(saveFullOutput(q, 'b', 'y'.repeat(150), { maxBytes: 1000, sessionMaxBytes: 200 }), undefined, 'session quota stops saving')
  const rows = rf(ledgerPath('f-quota'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.ok(rows.some(r => r.reason === 'full-output-session-quota'), 'quota ledgered')
  // symlinked session output dir refused
  md(join(COGNITEX_TEST_HOME, 'outputs'), { recursive: true })
  symlinkSync(root, join(COGNITEX_TEST_HOME, 'outputs', 'f-link'))
  assert.equal(saveFullOutput({ id: 'f-link' }, 'c', 'zzz'), undefined, 'symlinked outputs dir refused')
  // legacy /tmp dir not written
  saveFullOutput({ id: 'f-legacy' }, 'f-legacy-zzz', 'q')
  assert.ok(!ex(join(tmpdir(), 'cognitex-output', 'f-legacy-zzz.txt')) && !ex(join(tmpdir(), 'cognitex-output', 'f-legacy', 'f-legacy-zzz.txt')), 'legacy /tmp dir not written')

  // bad regex falls back
  assert.equal(compileBashCapPattern('(a+)+$').fallback, 'nested-quantifier')
  assert.equal(compileBashCapPattern('([').fallback, 'invalid-regex')
  assert.equal(compileBashCapPattern('x'.repeat(500)).fallback, 'too-long')
  assert.equal(compileBashCapPattern(42).fallback, 'wrong-type')
  assert.ok(compileBashCapPattern('boom|bad').pattern.test('BOOM'))
  assert.equal(compileBashCapPattern(undefined).pattern, undefined)

  // isError bash results are capped too
  const big = 'e'.repeat(20000)
  const out = capBashDecision({ name: 'bash', callId: 'ie', agent: { session: { id: 'f-err' } } }, { isError: true, content: [{ type: 'text', text: big }] }, { kind: 'accept', content: [{ type: 'text', text: big }] }, { maxChars: 2000, mode: 'head-tail' })
  assert.ok(out.content[0].text.length < 5000, 'isError result capped')

  // marker no longer claims sandbox /tmp
  const { capBashText } = await import('../src/masking/reads.js')
  assert.ok(!/sandbox|its \/tmp is separate/.test(capBashText('z'.repeat(9000), 2000, '/h/o.txt')))

  // trace path
  assert.equal(traceTarget(join(COGNITEX_TEST_HOME, 't.jsonl')).ok, true)
  assert.equal(traceTarget(join(d, 'evil')).ok, false, 'symlink trace refused')
  assert.equal(traceTarget(join(root, 'linkdir', 'p.jsonl')).ok, false, 'symlinked parent refused')

  // compat gate
  assert.equal(checkDshCompat('0.2.2-rc.1').ok, true)
  assert.equal(checkDshCompat('0.2.0-rc.2').ok, true)
  assert.equal(checkDshCompat('0.1.9').ok, false)
  assert.equal(checkDshCompat('1.0.0').ok, false)
  assert.equal(checkDshCompat(undefined).ok, true, 'unknown version is allowed (recorded)')
  const mount = () => {
    const handlers = {}
    const self = { on(e, fn) { (handlers[e] ??= []).push(fn) }, get: () => undefined, inject() {}, tools: { register() {} }, logger: { info() {}, warn() {} }, plugin(spec) { spec.apply(self); return { dispose() {} } } }
    idx.apply(self, { anchor: false, loopGuard: false })
    return handlers
  }
  setDshVersionForTest('0.2.2-rc.1'); const okH = mount()
  setDshVersionForTest('9.0.0'); const badH = mount()
  setDshVersionForTest(undefined)
  assert.equal(badH['agent/pre-step'].length, okH['agent/pre-step'].length - 1, 'attribution relabel not mounted outside the tested range')
  const g = rf(ledgerPath(null), 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.ok(g.some(r => r.kind === 'compat' && r.reason === 'dsh-version-untested'), 'gate ledgered')
  console.log('workstream F ok')
}
