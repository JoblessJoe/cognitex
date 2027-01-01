import { realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { cognitexHome, errData, record } from '../infra/ledger.js'
import { appendSafe, assertOwnedPlain, ensureDir } from '../infra/safe-fs.js'

/**
 * Where a debug trace may be written: inside COGNITEX_HOME (dirs are ours), or
 * an existing/new plain file whose parent directory path has no symlinks. The
 * append itself is O_NOFOLLOW + owner-checked.
 * @returns {{ ok: boolean, path?: string, inside?: boolean, reason?: string }}
 */
export function traceTarget(path) {
  if (!path) return { ok: false, reason: 'unset' }
  const abs = resolve(path)
  const rel = relative(resolve(cognitexHome()), abs)
  const inside = rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
  try {
    if (inside) { ensureDir(dirname(abs)); assertOwnedPlain(abs); return { ok: true, path: abs, inside } }
    if (realpathSync(dirname(abs)) !== dirname(abs)) return { ok: false, reason: 'symlinked-parent' }
    const st = assertOwnedPlain(abs)
    if (st && !st.isFile()) return { ok: false, reason: 'not-a-file' }
    return { ok: true, path: abs, inside }
  } catch (error) {
    return { ok: false, reason: error?.code === 'ESYMLINK' ? 'symlink' : String(error?.message ?? error) } // ledger-exempt: returned as `reason`, the caller records it
  }
}
let traceRejected = false
/** One trace line; any problem is recorded (rejection once per process). */
export function traceWrite(session, obj) {
  const want = process.env.COGNITEX_TRACE
  if (!want) return
  const t = traceTarget(want)
  if (!t.ok) {
    if (!traceRejected) { traceRejected = true; record(session, 'notice', { reason: 'trace-path-rejected', path: want, why: t.reason }) }
    return
  }
  try {
    appendSafe(t.path, JSON.stringify({ t: Date.now(), ...obj }) + '\n', { mkdir: false })
  } catch (error) {
    record(session, 'error', errData('COGNITEX_TRACE write', error))
  }
}
