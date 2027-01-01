import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { record } from '../infra/ledger.js'
import { queueNotice } from '../state/operator-notices.js'

/** History rewrites (masking, curate, attribution relabel) were only tested against this dsh-compaction range. */
export const TESTED_DSH_RANGE = { min: '0.2.0-rc.2', maxExclusive: '0.3.0' }

function parseVer(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([\w.]+))?/.exec(String(v ?? ''))
  return m ? { n: [+m[1], +m[2], +m[3]], pre: m[4]?.split('.') } : null
}
/** semver-ish compare (prerelease < release; prerelease ids compared piecewise). */
function cmpVer(a, b) {
  for (let i = 0; i < 3; i += 1) if (a.n[i] !== b.n[i]) return a.n[i] < b.n[i] ? -1 : 1
  if (!a.pre && !b.pre) return 0
  if (!a.pre) return 1
  if (!b.pre) return -1
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i += 1) {
    const x = a.pre[i]; const y = b.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const nx = /^\d+$/.test(x); const ny = /^\d+$/.test(y)
    if (nx && ny) return +x < +y ? -1 : 1
    if (nx !== ny) return nx ? -1 : 1
    return x < y ? -1 : 1
  }
  return 0
}
/** @returns {{ ok: boolean, unknown?: boolean, version?: string }} unknown versions are allowed (recorded by the caller). */
export function checkDshCompat(version) {
  const v = parseVer(version)
  if (!v) return { ok: true, unknown: true }
  const ok = cmpVer(v, parseVer(TESTED_DSH_RANGE.min)) >= 0 && cmpVer(v, parseVer(TESTED_DSH_RANGE.maxExclusive)) < 0
  return { ok, version: String(version) }
}
let forcedDshVersion = null
/** Test seam: pretend this dsh version is installed (undefined resets to detection). */
export function setDshVersionForTest(v) { forcedDshVersion = v === undefined ? null : v }
/** Installed `@deepseek-ai/dsh-compaction` version, or undefined when it can't be found. */
function detectDshVersion() {
  if (forcedDshVersion !== null) return forcedDshVersion
  try {
    let dir = dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-compaction')))
    for (let i = 0; i < 6; i += 1, dir = dirname(dir)) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
        if (pkg.name === '@deepseek-ai/dsh-compaction') return pkg.version
      } catch { /* ledger-exempt: no package.json at this level; keep walking up */ }
    }
  } catch { /* ledger-exempt: package not resolvable; version stays unknown and the caller records that */ }
  return undefined
}
let compatNoticed = false

/**
 * Whether history rewrites (masking, curate, attribution relabel) may run on the
 * installed dsh. Records the verdict in the ledger and, once per process, tells
 * the operator when the version is outside the tested range.
 */
export function historyRewritesAllowed() {
  const dshVersion = detectDshVersion()
  const compat = checkDshCompat(dshVersion)
  if (compat.unknown) record(null, 'compat', { reason: 'dsh-version-unknown', tested: TESTED_DSH_RANGE })
  if (!compat.ok) {
    record(null, 'compat', { reason: 'dsh-version-untested', dshVersion, tested: TESTED_DSH_RANGE, disabled: ['mask', 'curate', 'attribution'] })
    if (!compatNoticed) {
      compatNoticed = true
      queueNotice(null, `cognitex: dsh ${dshVersion} is outside the tested range (>=${TESTED_DSH_RANGE.min} <${TESTED_DSH_RANGE.maxExclusive}); history rewrites (masking, attribution labels) are OFF. Compaction, anchor and loop guard still run.`)
    }
  }
  return compat.ok
}
