import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cognitexHome, errData, record, sha256 } from '../infra/ledger.js'
import { assertOwnedPlain, ensureDir } from '../infra/safe-fs.js'
import { reapFullOutputDir, reapOutputTree } from './output-reaper.js'

// Reaping is O(files) per scan; doing it on every capped bash call grew with
// uptime for no benefit (2026-12-27 review). At most one sweep per hour.
let lastFullOutputReap = 0
const FULL_OUTPUT_REAP_THROTTLE_MS = 3_600_000

/** Where a session's saved bash outputs live: `<home>/outputs/<session>/<callId>.txt`. */
export const outputsRoot = () => join(cognitexHome(), 'outputs')

/** Safe path segment from a session / call id. */
const segment = id => String(id ?? 'unknown').replace(/[^\w.-]/g, '_').slice(0, 120) || 'unknown'

/** Per saved bash output: bytes kept (tail). Per session: total bytes across its saved outputs. */
export const OUTPUT_MAX_BYTES = 5 * 1024 * 1024
export const OUTPUT_SESSION_MAX_BYTES = 100 * 1024 * 1024

function dirBytes(dir) {
  let total = 0
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isFile()) total += statSync(join(dir, e.name)).size
  return total
}

/**
 * Save an uncapped bash output under `<home>/outputs/<session>/<callId>.txt`
 * (dir 0700, file 0600, `wx`: never overwrites — a repeated call id gets a
 * numeric suffix unless the bytes are identical; symlinks refused). Output over
 * `maxBytes` keeps its tail (`truncated`); a session over `sessionMaxBytes`
 * saves nothing more (ledgered). Returns where it went, or undefined if
 * nothing was written (every cause is ledgered).
 * @returns {{ path: string, bytes: number, sha256: string, truncated?: boolean, originalBytes?: number } | undefined}
 */
export function saveFullOutput(session, callId, text, { maxBytes = OUTPUT_MAX_BYTES, sessionMaxBytes = OUTPUT_SESSION_MAX_BYTES } = {}) {
  try {
    const root = outputsRoot()
    const dir = join(root, segment(session?.id))
    ensureDir(dir)
    const now = Date.now()
    if (now - lastFullOutputReap >= FULL_OUTPUT_REAP_THROTTLE_MS) {
      lastFullOutputReap = now
      const removed = reapOutputTree(root, { now }) + reapFullOutputDir(join(cognitexHome(), 'ledger'), { now }) + reapFullOutputDir(join(tmpdir(), 'cognitex-output'), { now })
      if (removed > 0) record(null, 'reap', { reason: 'old-bash-outputs', removed })
    }
    let body = text
    const originalBytes = Buffer.byteLength(text)
    const truncated = originalBytes > maxBytes
    if (truncated) body = `[cognitex: output truncated, last ${maxBytes} of ${originalBytes} bytes kept]\n` + Buffer.from(text).subarray(-maxBytes).toString('utf8')
    const size = Buffer.byteLength(body)
    if (dirBytes(dir) + size > sessionMaxBytes) {
      record(session, 'bash-cap', { reason: 'full-output-session-quota', callId, bytes: size, sessionMaxBytes })
      return undefined
    }
    const digest = sha256(body)
    for (let n = 0; n < 100; n += 1) {
      const file = join(dir, `${segment(callId)}${n === 0 ? '' : `-${n}`}.txt`)
      const result = { path: file, bytes: size, sha256: digest, ...(truncated ? { truncated, originalBytes } : {}) }
      try {
        writeFileSync(file, body, { flag: 'wx', mode: 0o600 })
        return result
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error // ledger-exempt: rethrown to the outer catch, which records it
        assertOwnedPlain(file)
        if (sha256(readFileSync(file, 'utf8')) === digest) return result
      }
    }
    throw new Error('too many saved outputs share one call id')
  } catch (error) {
    record(session, 'error', errData('saveFullOutput', error, { callId }))
    return undefined
  }
}
