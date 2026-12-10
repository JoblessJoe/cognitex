// Oracle check for a chain: before the gold patch the bug's tests must FAIL, after it they must PASS (cumulatively).
// Only chains that pass are usable. Usage: node validate.mjs <chain-id> [...]   (appends passing ids to validated.json)
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { chains, prepare, gradeBug } from './index.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const vf = join(HERE, 'validated.json')
const ok = existsSync(vf) ? JSON.parse(readFileSync(vf, 'utf8')) : []
for (const id of process.argv.slice(2)) {
  const chain = chains().find(c => c.id === id || c.id.endsWith(id))
  if (!chain) { console.log('unknown chain', id); continue }
  const idx = chains().indexOf(chain)
  const dir = mkdtempSync(join(tmpdir(), 'cxb-val-'))
  const ctx = { seed: 1 }
  try {
    // route pick() to this chain regardless of validated.json
    process.env.CXB_FORCE_CHAIN = chain.id
    prepare(dir, ctx)
    let good = true
    for (let k = 0; k < chain.bugs.length; k++) {
      const before = gradeBug(dir, ctx, k)
      writeFileSync(join(dir, '.gold.patch'), chain.bugs[k].patch)
      try { execFileSync('git', ['apply', '--whitespace=nowarn', '.gold.patch'], { cwd: dir, stdio: 'pipe' }) } catch (e) { console.log(`  bug ${k + 1}: gold patch does not apply`); good = false; break }
      const after = gradeBug(dir, ctx, k)
      console.log(`  bug ${k + 1}: before solved=${before.solved} (f2p ${before.f2pPassed}/${before.f2pTotal}) -> after solved=${after.solved} (f2p ${after.f2pPassed}/${after.f2pTotal}, p2pBroken ${after.p2pBroken}, regress ${after.regressions}, tests ran ${after.testsRan})`)
      if (before.solved || !after.solved) { good = false; break }
    }
    console.log(chain.id, good ? 'VALID' : 'INVALID')
    if (good && !ok.includes(chain.id)) { ok.push(chain.id); writeFileSync(vf, JSON.stringify(ok, null, 1)) }
  } catch (e) { console.log(chain.id, 'ERROR', String(e).slice(0, 300)) }
  finally { rmSync(dir, { recursive: true, force: true }); delete process.env.CXB_FORCE_CHAIN }
}
