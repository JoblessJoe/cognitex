import './helpers/test-home.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { REPO_ROOT, pluginSourceFiles } from './helpers/plugin-source.js'
import { relative } from 'node:path'

// Source scan: every catch in the plugin's source records to the ledger (or says why not).
{
  const files = pluginSourceFiles()
  const bad = []
  for (const f of files) {
    const src = readFileSync(f, 'utf8')
    const re = /\bcatch\b\s*(\([^)]*\))?\s*\{|\.catch\(/g
    for (let m; (m = re.exec(src));) {
      const lineStart = src.lastIndexOf('\n', m.index) + 1
      if (/^\s*(\/\/|\*|\/\*)/.test(src.slice(lineStart, m.index + 1))) continue
      let i = m.index + m[0].length, depth = 1
      const open = m[0].endsWith('{') ? '{' : '('
      const close = open === '{' ? '}' : ')'
      for (; i < src.length && depth > 0; i++) { if (src[i] === open) depth++; else if (src[i] === close) depth-- }
      const block = src.slice(m.index, i)
      if (!/\brecord\(|ledger-exempt/.test(block)) bad.push(`${relative(REPO_ROOT, f)}:${src.slice(0, m.index).split('\n').length}`)
    }
  }
  assert.deepEqual(bad, [], `catch blocks without record(...) or "// ledger-exempt: reason": ${bad.join(', ')}`)
  console.log('catch-scan ok')
}
