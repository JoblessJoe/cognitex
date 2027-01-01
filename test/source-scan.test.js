import './helpers/test-home.js'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'

// Source scan: every catch in the plugin's source records to the ledger (or says why not).
{
  const { readFileSync: rf, readdirSync: rd } = await import('node:fs')
  const files = rd(new URL('..', import.meta.url)).filter(f => f.endsWith('.js') && !f.startsWith('test') && f !== 'client.js')
  const bad = []
  for (const f of files) {
    const src = rf(new URL(`../${f}`, import.meta.url), 'utf8')
    const re = /\bcatch\b\s*(\([^)]*\))?\s*\{|\.catch\(/g
    for (let m; (m = re.exec(src));) {
      const lineStart = src.lastIndexOf('\n', m.index) + 1
      if (/^\s*(\/\/|\*|\/\*)/.test(src.slice(lineStart, m.index + 1))) continue
      let i = m.index + m[0].length, depth = 1
      const open = m[0].endsWith('{') ? '{' : '('
      const close = open === '{' ? '}' : ')'
      for (; i < src.length && depth > 0; i++) { if (src[i] === open) depth++; else if (src[i] === close) depth-- }
      const block = src.slice(m.index, i)
      if (!/\brecord\(|ledger-exempt/.test(block)) bad.push(`${f}:${src.slice(0, m.index).split('\n').length}`)
    }
  }
  assert.deepEqual(bad, [], `catch blocks without record(...) or "// ledger-exempt: reason": ${bad.join(', ')}`)
  console.log('catch-scan ok')
}
