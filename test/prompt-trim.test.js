import './helpers/test-home.js'
import assert from 'node:assert/strict'
import { DEFAULT_SUMMARY_HINTS, SUMMARY_HINTS_SECTION_NAME, trimAssembly, withSummaryHints } from '../src/context/prompt-trim.js'

console.log('15) T7: summaryHints — compaction guidance section injected after trim...')
{
  const { parseSummaryHints } = await import('../src/config/config-parsers.js')

  // Config parsing.
  assert.equal(parseSummaryHints(true), DEFAULT_SUMMARY_HINTS, 'true -> default text')
  assert.equal(parseSummaryHints(undefined), DEFAULT_SUMMARY_HINTS, 'undefined -> default text')
  assert.equal(parseSummaryHints(false), null, 'false -> off')
  assert.equal(parseSummaryHints('  Keep X. '), 'Keep X.', 'string -> trimmed custom text')
  assert.throws(() => parseSummaryHints('   '), /non-empty string/, 'blank string rejected')
  assert.throws(() => parseSummaryHints(42), /summaryHints/, 'number rejected')

  // Section injection: appended once, idempotent on repeat, replaces an
  // earlier instance of the same section.
  const assembly = { sections: [{ name: 'persona', text: 'You are helpful.' }], contexts: [] }
  const withDefault = withSummaryHints(assembly, DEFAULT_SUMMARY_HINTS)
  assert.equal(withDefault.sections.length, 2, 'one section added')
  assert.equal(withDefault.sections.at(-1).name, SUMMARY_HINTS_SECTION_NAME, 'guidance section is appended')
  assert.equal(withDefault.sections.at(-1).text, DEFAULT_SUMMARY_HINTS, 'default text used')
  assert.equal(assembly.sections.length, 1, 'input assembly untouched (pure)')
  assert.equal(withSummaryHints({ sections: [{ name: 'a', order: 5, text: 'x' }], contexts: [] }, 'h').sections.at(-1).order, 6, '0.3 sections need a finite order')

  const again = withSummaryHints(withDefault, 'Custom guidance.')
  assert.equal(again.sections.length, 2, 're-injection replaces, not duplicates')
  assert.equal(again.sections.at(-1).text, 'Custom guidance.', 'custom text respected')

  // The section survives a prompt.trim config that cuts other sections:
  // trim first (drops persona, caps everything), THEN append the hints.
  const trimmed = trimAssembly(assembly, { dropSections: ['persona'], maxSectionChars: 10 })
  const final = withSummaryHints(trimmed, DEFAULT_SUMMARY_HINTS)
  assert.equal(final.sections.filter(s => s.name === 'persona').length, 0, 'persona dropped by trim')
  assert.equal(final.sections.at(-1).name, SUMMARY_HINTS_SECTION_NAME, 'hints survive trim')
  assert.equal(final.sections.at(-1).text, DEFAULT_SUMMARY_HINTS, 'hints not cut')
}


console.log('prompt-trim: drop, replace, cut with a visible note...')
{
  const assembly = {
    sections: [{ name: 'persona', text: 'p' }, { name: 'tool-bash', text: 'x'.repeat(500) }, { name: 'plan', text: 'q' }],
    contexts: [{ name: 'agents-md', text: 'y'.repeat(1000) }],
    variables: {},
  }
  const out = trimAssembly(assembly, { dropSections: ['plan'], sections: { persona: 'P' }, maxContextChars: 100 })
  assert.deepEqual(out.sections.map(s => s.name), ['persona', 'tool-bash'])
  assert.equal(out.sections[0].text, 'P')
  assert.equal(out.sections[1].text.length, 500, 'no section cap set')
  assert.ok(out.contexts[0].text.includes('900 more characters not shown'))
  assert.equal(assembly.sections.length, 3, 'input untouched')
  assert.deepEqual(trimAssembly(assembly, {}).sections, assembly.sections, 'default: nothing cut')
}

// trimAssembly: a mistyped cap (not in the zod schema; extra keys stay legal)
// must leave the entry alone, never slice to a garbage length (2026-12-27 review).
{
  const assembly = {
    sections: [{ name: 'persona', text: 'x'.repeat(500) }],
    contexts: [{ name: 'agents-md', text: 'y'.repeat(500) }],
    variables: {},
  }
  for (const bad of [true, {}, NaN, 'abc', -5, 0]) {
    const out = trimAssembly(assembly, { maxSectionChars: bad, maxContextChars: bad })
    assert.equal(out.sections[0].text.length, 500, `maxSectionChars ${String(bad)}: untouched`)
    assert.equal(out.contexts[0].text.length, 500, `maxContextChars ${String(bad)}: untouched`)
  }
  // A numeric string is a mistyped value (config is unvalidated) -> untouched.
  const str = trimAssembly(assembly, { maxSectionChars: '100' })
  assert.equal(str.sections[0].text.length, 500, 'numeric-string cap: untouched')
}
