import './helpers/test-home.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { posix } from 'node:path'

// packaging: every locally-imported module must be listed in package.json
// files[] — the npm tarball has to be loadable. Modules were once missing from
// files[]: a published package that throws ERR_MODULE_NOT_FOUND on first import.
{
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const isShipped = file => pkg.files.some(entry => file === entry || file.startsWith(`${entry}/`))
  const seen = new Set()
  const missing = []
  const walk = file => {
    if (seen.has(file)) return
    seen.add(file)
    const src = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
    for (const m of src.matchAll(/from\s+'(\.{1,2}\/[^']+)'/g)) {
      const dep = posix.normalize(posix.join(posix.dirname(file), m[1]))
      if (!isShipped(dep)) missing.push(`${dep} (imported by ${file})`)
      walk(dep)
    }
  }
  walk('index.js')
  walk(pkg.exports['./client'].slice(2))
  assert.deepEqual(missing, [], `files[] must cover the import closure: ${missing.join(', ')}`)
  console.log('packaging: import closure covered by files[] ok')
}
