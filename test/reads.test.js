import './helpers/test-home.js'
import { makeLiveSession } from './helpers/session-doubles.js'
import assert from 'node:assert/strict'
import { isMasked } from '../src/masking/mask-markers.js'
import { maskResults } from '../src/masking/mask-results.js'
import { capReadText, readRange } from '../src/masking/read-range.js'
import { supersededReads } from '../src/masking/superseded-reads.js'
import { recallToolOutput } from '../src/masking/recall.js'

console.log('reads: range parse and line-boundary cap...')
{
  const text = Array.from({ length: 100 }, (_, i) => `${i + 1}: ${'a'.repeat(50)}`).join('\n')
    + '\n\n(End of file - total 100 lines)'
  assert.deepEqual(readRange(text), { first: 1, last: 100 })
  const capped = capReadText(text, 1000)
  assert.ok(capped.length < 1200)
  const range = readRange(capped)
  assert.equal(range.first, 1)
  assert.ok(capped.endsWith(`Use offset=${range.last + 1} to continue.)`))
  assert.ok(!capped.includes('End of file'), 'stale dsh footer dropped')
  assert.equal(capReadText(text, 100_000), undefined, 'fits: untouched')
}

console.log('reads: outdated copies found, newest kept...')
{
  const lines = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `${from + i}: ${'b'.repeat(40)}`).join('\n')
  const call = (id, name, args) => ({ type: 'tool-call', id, name, arguments: JSON.stringify(args) })
  const assistant = (...calls) => ({ type: 'assistant/message', data: { message: { role: 'assistant', content: calls } } })
  const result = (id, text) => ({ type: 'tool/result', data: { message: { role: 'tool', toolCallId: id, content: [{ type: 'text', text }] } } })
  const session = makeLiveSession([
    { type: 'system/message' },
    assistant(call('c1', 'read', { file_path: 'a.js' })), result('c1', lines(1, 50)), // seq 1,2: covered by c3
    assistant(call('c2', 'read', { file_path: 'b.js' })), result('c2', lines(1, 50)), // seq 3,4: rewritten by c4
    assistant(call('c3', 'read', { file_path: 'a.js' })), result('c3', lines(1, 80)), // seq 5,6: newest a.js
    assistant(call('c4', 'write', { file_path: 'b.js', content: 'x' })), result('c4', 'Updated file'),
    assistant(call('c5', 'read', { file_path: 'a.js', offset: 60 })), result('c5', lines(60, 80)), // partial: keeps c3
  ])
  const found = supersededReads(session, { minChars: 100, isMasked })
  assert.deepEqual(found.map(f => [f.seq, f.reason]), [[2, 'reread'], [4, 'rewritten']])

  maskResults(session, found, { previewChars: 300, estimate: m => JSON.stringify(m).length, freeze: m => m })
  const hidden = session.eventAt(session.surface.nodes[2]).data.message.content[0].text
  assert.ok(hidden.startsWith('[cognitex: old read of a.js lines 1-50 hidden'))
  assert.ok(isMasked([{ type: 'text', text: hidden }], session.eventAt(session.surface.nodes[2]), session))
  assert.deepEqual(supersededReads(session, { minChars: 100, isMasked }), [], 'not hidden twice')
  assert.equal(recallToolOutput(session, session.surface.nodes[2]).text, lines(1, 50))

  // 2026-12-27 review: `edit` counts as a write tool (DEFAULT_WRITE_TOOLS
  // includes it), so a read superseded by an edit of the same file is found.
  const edited = makeLiveSession([
    assistant(call('e1', 'read', { file_path: 'a.js' })), result('e1', lines(1, 50)),
    assistant(call('e2', 'edit', { file_path: 'a.js', old_string: 'a', new_string: 'b' })), result('e2', 'edited'),
  ])
  const foundEdit = supersededReads(edited, { minChars: 100, isMasked })
  assert.deepEqual(foundEdit.map(f => [f.seq, f.reason]), [[1, 'rewritten']], 'edit of the same file supersedes its read')
}


// reads: configurable read/write tool names (read cap no longer assumes 'read')
{
  const { isReadToolName, isWriteToolName, DEFAULT_READ_TOOLS } = await import('../src/masking/tool-names.js')
  assert.ok(isReadToolName('read'), 'default read matches')
  assert.ok(isReadToolName('Read'), 'case-insensitive')
  assert.ok(!isReadToolName('write'), 'write is not read')
  assert.ok(isReadToolName('read_file', ['read_file']), 'custom name matches')
  assert.ok(!isReadToolName('read_file'), 'custom name not in default list')
  assert.ok(isWriteToolName('write') && !isWriteToolName('read'), 'write matcher')
  assert.deepEqual(DEFAULT_READ_TOOLS, ['read'], 'default is dsh read')
  console.log('reads tool-name config ok')
}

// B9: errorsCap survives a /g regex (no alternating-line skipping).
{
  const { capBashText } = await import('../src/bash-output/cap-bash-text.js')
  // 200 lines, half errors; maxChars small enough that the errors-mode output
  // (100 error lines + last 50) is the SMALLER cut and therefore the one
  // capBashText returns.
  const lines = []
  for (let i = 0; i < 200; i += 1) lines.push(i % 2 === 0 ? `error line ${i}` : `noise line ${i}`)
  const text = lines.join('\n')
  const out = capBashText(text, 2000, '/tmp/g.txt', { mode: 'errors', patterns: /error/gi })
  assert.ok(out !== undefined, 'capped')
  const kept = (out.match(/error line \d+/g) ?? []).length
  // All 100 error lines match the pattern; a /g regex used to skip every
  // other one (lastIndex advances between .test() calls).
  assert.equal(kept, 100, `all error lines kept, got ${kept}`)
  console.log('B9 errorsCap /g-regex ok')
}

// B15: path normalisation in supersededReads
{
  const { supersededReads: sup } = await import('../src/masking/superseded-reads.js')
  const lines = n => Array.from({ length: n }, (_, i) => `${i + 1}: ${'c'.repeat(20)}`).join('\n')
  const call = (id, name, file_path) => ({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id, name, arguments: { file_path } }] } } })
  const res = (id, text) => ({ type: 'tool/result', data: { message: { role: 'tool', toolCallId: id, content: [{ type: 'text', text }] } } })
  const s = makeLiveSession([call('a', 'read', './src/a.js'), res('a', lines(40)), call('b', 'read', '/work/src/a.js'), res('b', lines(40))])
  assert.equal(sup(s, { minChars: 100, isMasked, cwd: '/work' }).length, 1, './x and /cwd/x are the same file')
  const s2 = makeLiveSession([call('a', 'read', 'src/a.js'), res('a', lines(40)), call('b', 'read', './src//a.js'), res('b', lines(40))])
  assert.equal(sup(s2, { minChars: 100, isMasked }).length, 1, 'no cwd: ./ and // normalised')
  console.log('D: path normalisation ok')
}
