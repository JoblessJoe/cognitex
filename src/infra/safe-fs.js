/**
 * Safe state-file helpers: dirs 0700, files 0600, no symlink following, owner
 * check. Pure node:fs, no ledger dependency (ledger.js uses these too); callers
 * record failures.
 * @module cognitex-safefs
 */
import { closeSync, constants, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync, chmodSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { homedir } from 'node:os'

const fail = (msg, code) => Object.assign(new Error(msg), { code })

/** cognitex's state dir (`COGNITEX_HOME` overrides). Read lazily. */
export function cognitexHome() {
  return process.env.COGNITEX_HOME || join(homedir(), '.dsh', 'cognitex')
}

/** lstat `path`; throw on a symlink or a foreign owner. Returns the stats, or null if absent. */
export function assertOwnedPlain(path) {
  let st
  try { st = lstatSync(path) } catch (error) { // ledger-exempt: ENOENT -> null; anything else is rethrown to the caller, who records it
    if (error?.code === 'ENOENT') return null
    throw error
  }
  if (st.isSymbolicLink()) throw fail(`refusing symlink: ${path}`, 'ESYMLINK')
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw fail(`not owned by this user: ${path}`, 'EFOREIGN')
  return st
}

/** mkdir -p with 0700; every component under COGNITEX_HOME (and `dir` itself) is checked, none may be a symlink. */
export function ensureDir(dir) {
  dir = resolve(dir)
  const home = resolve(cognitexHome())
  const rel = relative(home, dir)
  const under = rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep))
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const parts = under ? [home, ...rel.split(sep).filter(Boolean).map((_, i, a) => join(home, ...a.slice(0, i + 1)))] : [dir]
  for (const p of parts) {
    const st = assertOwnedPlain(p)
    if (!st?.isDirectory()) throw fail(`not a directory: ${p}`, 'ENOTDIR')
  }
  if ((lstatSync(dir).mode & 0o777) !== 0o700) chmodSync(dir, 0o700)
}

/** Atomic write: exclusive 0600 tmp file, then rename over `path` (a symlink at `path` is refused). */
export function writeFileSafe(path, data) {
  ensureDir(dirname(path))
  const st = assertOwnedPlain(path)
  if (st && !st.isFile()) throw fail(`not a regular file: ${path}`, 'ENOTFILE')
  const tmp = `${path}.tmp-${process.pid}-${Date.now().toString(36)}`
  const fd = openSync(tmp, 'wx', 0o600)
  try {
    writeSync(fd, data)
    closeSync(fd)
    renameSync(tmp, path)
  } catch (error) { // ledger-exempt: cleanup, then rethrown to the caller, who records it
    try { closeSync(fd) } catch { /* ledger-exempt: already closed */ }
    try { unlinkSync(tmp) } catch { /* ledger-exempt: already gone */ }
    throw error
  }
}

/** Append (O_NOFOLLOW, 0600 on create, owner checked). `mkdir: false` leaves the parent dir alone (paths outside COGNITEX_HOME). */
export function appendSafe(path, data, { mkdir = true } = {}) {
  if (mkdir) ensureDir(dirname(path))
  const st = assertOwnedPlain(path)
  if (st && !st.isFile()) throw fail(`not a regular file: ${path}`, 'ENOTFILE')
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
  try { writeSync(fd, data) } finally { closeSync(fd) }
}
