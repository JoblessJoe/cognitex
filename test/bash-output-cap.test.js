import './helpers/test-home.js'
import { COGNITEX_TEST_HOME } from './helpers/test-home.js'
import assert from 'node:assert/strict'
import { mkdtempSync, utimesSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { reapFullOutputDir, FULL_OUTPUT_MAX_AGE_MS } from '../src/bash-output/output-reaper.js'
import { capBashDecision } from '../src/bash-output/cap-bash-decision.js'

console.log('bash: $TMPDIR full-output dir is reaped by age...')
{
  const dir = mkdtempSync(join(tmpdir(), 'sc-reap-test-'))
  const fresh = join(dir, 'fresh.txt')
  const stale = join(dir, 'stale.txt')
  const other = join(dir, 'other.txt')
  writeFileSync(fresh, 'fresh')
  writeFileSync(stale, 'stale')
  // A newer file in the same dir must be left alone.
  writeFileSync(other, 'x')
  const now = Date.now()
  // Age the stale file past the max, keep the others current.
  utimesSync(stale, new Date(now - FULL_OUTPUT_MAX_AGE_MS - 1000), new Date(now - FULL_OUTPUT_MAX_AGE_MS - 1000))
  utimesSync(fresh, new Date(now - 1000), new Date(now - 1000))
  utimesSync(other, new Date(now - 1000), new Date(now - 1000))
  const removed = reapFullOutputDir(dir, { now })
  assert.equal(removed, 1, 'only the stale file removed')
  assert.ok(!existsSync(stale), 'stale file gone')
  assert.ok(existsSync(fresh), 'fresh file kept')
  assert.ok(existsSync(other), 'newer file kept')
  // Reaping again is a no-op (nothing left to remove).
  assert.equal(reapFullOutputDir(dir, { now }), 0)
  rmSync(dir, { recursive: true, force: true })
}

console.log('bash: cap hook decision transform never throws, caps when it should...')
{
  const opts = { maxChars: 100, mode: 'head-tail' }
  const big = 'x'.repeat(500)
  const accept = { kind: 'accept', content: [{ type: 'text', text: big }] }
  const exec = { name: 'bash', callId: 'c1' }
  const result = { isError: false, content: [{ type: 'text', text: big }] }
  // A big accepted bash result is capped (marker present, shorter).
  const capped = capBashDecision(exec, result, { ...accept }, opts)
  assert.notEqual(capped, accept, 'a big result is transformed')
  assert.match(capped.content[0].text, /cut \d+ chars/, 'capped text carries the cut marker')
  assert.ok(capped.content[0].text.length < big.length, 'shorter than the original')
  // Malformed content (undefined / non-array) returns the decision untouched,
  // never throwing — this is the whole point of the guard.
  const noContent = { kind: 'accept' }
  assert.equal(capBashDecision(exec, {}, noContent, opts), noContent, 'undefined content: untouched, no throw')
  const strContent = { kind: 'accept', content: 'not an array' }
  assert.equal(capBashDecision(exec, { content: 'not an array' }, strContent, opts), strContent, 'non-array content: untouched, no throw')
  // Not a bash tool or not an accept: untouched. An isError result is capped too.
  const other = { kind: 'accept', content: [{ type: 'text', text: big }] }
  assert.equal(capBashDecision({ name: 'read', callId: 'c2' }, result, other, opts), other, 'non-bash tool: untouched')
  const notAccept = { kind: 'reject', content: [{ type: 'text', text: big }] }
  assert.equal(capBashDecision(exec, result, notAccept, opts), notAccept, 'non-accept decision: untouched')
  const errResult = { isError: true, content: [{ type: 'text', text: big }] }
  const errAccept = { kind: 'accept', content: [{ type: 'text', text: big }] }
  assert.notEqual(capBashDecision(exec, errResult, errAccept, opts), errAccept, 'isError result is capped too (WS-F: failed output is often the largest)')
  // Small text under the cap: untouched.
  const small = { kind: 'accept', content: [{ type: 'text', text: 'tiny' }] }
  assert.equal(capBashDecision(exec, { content: [{ type: 'text', text: 'tiny' }] }, small, opts), small, 'small result: untouched')
}


// bash cap: head + tail kept, middle cut, pointer to saved file
{
  const { BASH_ERROR_TAIL_LINES, BASH_ERROR_LINE_PATTERN, capBashText } = await import('../src/bash-output/cap-bash-text.js')
  const text = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join('\n') + '\nERROR: boom exit 1'
  const out = capBashText(text, 4000, '/tmp/x.txt')
  assert.ok(out.length < 4300, `capped size ${out.length}`)
  assert.ok(out.startsWith('line 0\n'), 'head kept')
  assert.ok(out.endsWith('ERROR: boom exit 1'), 'tail (error) kept')
  // T8: explicit full-log override — marker names the path and how to page it.
  assert.match(out, /Full output \(\d+ chars\) saved to \/tmp\/x\.txt/)
  assert.match(out, /use the read or grep tool on that path \(read takes offset/)
  assert.equal(capBashText('short', 4000), undefined, 'fits: untouched')

  // T8 errors mode: a mostly-noise log with error lines in the MIDDLE (far from
  // the tail). Errors-only is much smaller than head-tail, so it is chosen;
  // error lines + last N kept, everything else dropped.
  const top = Array.from({ length: 1500 }, (_, i) => `info line ${i}`).join('\n')
  const bottom = Array.from({ length: 1500 }, (_, i) => `info line ${1500 + i}`).join('\n')
  const errLog = `${top}\nFATAL: crash at step 3\nTraceback (most recent call last):\n  File x\n${bottom}\nline tail1\nline tail2`
  const errOut = capBashText(errLog, 4000, '/tmp/e.txt', { mode: 'errors' })
  assert.ok(errOut.length < 4000, `errors-only is small (${errOut.length})`)
  assert.ok(errOut.includes('FATAL: crash at step 3'), 'middle error line kept')
  assert.ok(errOut.includes('Traceback (most recent call last):'), 'traceback line kept')
  assert.ok(errOut.includes('line tail2'), 'last-N tail kept')
  assert.ok(!errOut.includes('info line 10'), 'head noise dropped')
  assert.ok(!errOut.includes('info line 2000'), 'middle noise dropped')
  assert.match(errOut, /kept \d+ of \d+ lines/, 'errors marker explains what was kept')

  // T8 errors mode fallback: a log that is almost entirely errors — errors-only
  // would be (nearly) the whole thing, bigger than head-tail, so fall back.
  const allErr = Array.from({ length: 3000 }, (_, i) => `ERROR thing ${i}`).join('\n')
  const fb = capBashText(allErr, 4000, '/tmp/f.txt', { mode: 'errors' })
  assert.ok(fb.length < 4300, `fell back to head-tail (${fb.length})`)
  assert.match(fb, /cut \d+ chars from the middle/, 'head-tail marker when falling back')

  // T8: custom patterns override the default error-line match. The middle
  // error line is no longer matched (and is not in the tail), so it is dropped.
  const custom = capBashText(errLog, 4000, '/tmp/c.txt', { mode: 'errors', patterns: /WATERMARK/i })
  assert.ok(custom !== undefined)
  assert.ok(!custom.includes('FATAL: crash at step 3'), 'unmatched middle line dropped under custom pattern')
  assert.ok(custom.includes('line tail2'), 'tail still kept under custom pattern')

  // Default pattern is case-insensitive and exported for reuse.
  assert.equal(BASH_ERROR_LINE_PATTERN.test('a fatal blow'), true, 'default matches fatal')
  assert.equal(BASH_ERROR_LINE_PATTERN.test('all good'), false, 'default skips clean lines')
  assert.equal(BASH_ERROR_TAIL_LINES, 50, 'default tail line count')
  console.log('bash cap ok (head-tail + errors)')
}

// Bash cap keeps the full output with the session (not 48h /tmp) and ledgers it.
{
  const { statSync: st } = await import('node:fs')
  const { ledgerPath, sha256 } = await import('../src/infra/ledger.js')
  const { reapOutputTree, OUTPUTS_MAX_AGE_MS } = await import('../src/bash-output/output-reaper.js')
  const { ANCHOR_MAX_AGE_MS: anchorAge } = await import('../src/anchor/anchor-reaper.js')
  const big = Array.from({ length: 900 }, (_, i) => `line ${i} ${'x'.repeat(20)}`).join('\n')
  const exec = { name: 'bash', callId: 'call/42', agent: { session: { id: 'out-sess' } } }
  const decision = { kind: 'accept', content: [{ type: 'text', text: big }] }
  const out = capBashDecision(exec, {}, decision, { maxChars: 2000, mode: 'head-tail' })
  const marker = out.content[0].text
  const path = join(COGNITEX_TEST_HOME, 'outputs', 'out-sess', 'call_42.txt')
  assert.ok(marker.includes(path), 'marker points at the per-session outputs path')
  assert.equal(readFileSync(path, 'utf8'), big, 'full output saved verbatim')
  assert.equal(st(path).mode & 0o777, 0o600); assert.equal(st(dirname(path)).mode & 0o777, 0o700)
  const entry = readFileSync(ledgerPath('out-sess'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).find(e => e.kind === 'bash-cap')
  assert.equal(entry.fullOutputPath, path); assert.equal(entry.fullOutputSha256, sha256(big)); assert.equal(entry.fullOutputBytes, Buffer.byteLength(big))
  assert.equal(entry.callId, 'call/42'); assert.equal(entry.beforeSha256, sha256(big)); assert.equal(entry.afterSha256, sha256(marker))
  // wx: a repeated call id never overwrites the earlier output.
  capBashDecision(exec, {}, { kind: 'accept', content: [{ type: 'text', text: big + 'DIFFERENT' }] }, { maxChars: 2000, mode: 'head-tail' })
  assert.equal(readFileSync(path, 'utf8'), big, 'first output untouched')
  assert.equal(readdirSync(dirname(path)).length, 2, 'second output stored under a new name')
  // retention = anchor retention (30 days), swept per session dir.
  assert.equal(OUTPUTS_MAX_AGE_MS, anchorAge)
  const old = join(dirname(path), 'old.txt'); writeFileSync(old, 'x'); utimesSync(old, new Date(Date.now() - 31 * 864e5), new Date(Date.now() - 31 * 864e5))
  assert.equal(reapOutputTree(join(COGNITEX_TEST_HOME, 'outputs')), 1)
  assert.ok(!existsSync(old) && existsSync(path), 'only the >30d file is reaped')
  console.log('bash output retention ok')
}
