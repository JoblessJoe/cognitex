import './helpers/test-home.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// packaging: every locally-imported module must be listed in package.json
// files[] — the npm tarball has to be loadable. anchor.js / loop-guard.js /
// terse-summary.js were once missing from files[] (index.js imports them):
// a published package that throws ERR_MODULE_NOT_FOUND on first import.
{
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const shipped = new Set(pkg.files)
  const seen = new Set()
  const missing = []
  const walk = file => {
    if (seen.has(file)) return
    seen.add(file)
    const src = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
    for (const m of src.matchAll(/from\s+'(\.\/[^']+)'/g)) {
      const dep = m[1].slice(2)
      if (!shipped.has(dep)) missing.push(`${dep} (imported by ${file})`)
      walk(dep)
    }
  }
  walk('index.js')
  walk('client.js')
  assert.deepEqual(missing, [], `files[] must cover the import closure: ${missing.join(', ')}`)
  console.log('packaging: import closure covered by files[] ok')
}
