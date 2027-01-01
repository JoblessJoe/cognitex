/**
 * Intervention ledger: every time cognitex changes, hides, injects, skips or
 * fails at something, it leaves one typed `cognitex/intervention` record here,
 * so a reviewer (or telemetry) can see what the agent saw and what the plugin
 * did to it. Nothing the plugin does should be silent.
 *
 * Backend, chosen once per process:
 *  1. dsh's durable session log, via `appendPluginRecord` (an ignorable
 *     `plugin:cognitex/intervention` event) when the installed dsh exports it;
 *  2. otherwise (older dsh, e.g. 0.0.1-rc.5, has no such export; or the append
 *     throws, e.g. reentrant publication) an append-only JSONL file at
 *     `<home>/ledger/<session-id>.jsonl` (file 0600, dir 0700).
 * `record()` never throws.
 *
 * @module cognitex-ledger
 */

import { createHash } from 'node:crypto'
import { readFileSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { appendSafe, cognitexHome } from './safe-fs.js'

export const LEDGER_RECORD_TYPE = 'plugin:cognitex/intervention'

export { cognitexHome }

let version = 'unknown'
try {
  version = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version ?? 'unknown'
} catch { /* ledger-exempt: the ledger itself; version just stays "unknown" */ }
export const PLUGIN_VERSION = version

/** @param {unknown} text @returns {string} hex sha256 of the text */
export function sha256(text) {
  return createHash('sha256').update(String(text ?? '')).digest('hex')
}

/** Last step seen per session id (set by the pre-step listener) so entries carry a step. */
const lastStep = new Map()
const LAST_STEP_MAX = 512
export function noteStep(session, step) {
  const id = session?.id
  if (typeof id !== 'string' || !Number.isFinite(step)) return
  lastStep.delete(id)
  lastStep.set(id, step)
  if (lastStep.size > LAST_STEP_MAX) lastStep.delete(lastStep.keys().next().value)
}

/** The last step `noteStep` saw for this session (undefined before the first). */
export function stepOf(session) {
  return lastStep.get(session?.id)
}

/**
 * Pure formatter. `data.before` / `data.after` (texts) are replaced by their
 * sha256 + char length; everything else is copied through as-is.
 * @param {string} kind - mask | curate | outdated-read | bash-cap | nudge | loop-guard | anchor | compaction | engine-tune | reply-cap | terse-swap | attribution | notice | error | ...
 * @param {Record<string, unknown>} [data] - `reason` (code), `step`, `tokensBefore`, `tokensAfter`, `before`, `after`, free extras.
 * @param {{ sessionId?: string, step?: number, now?: number }} [meta]
 */
export function formatEntry(kind, data = {}, meta = {}) {
  const { before, after, step, ...rest } = data ?? {}
  const entry = {
    type: 'cognitex/intervention',
    v: 1,
    plugin: 'cognitex',
    version: PLUGIN_VERSION,
    kind: String(kind),
    ts: meta.now ?? Date.now(),
    ...(meta.sessionId !== undefined ? { sessionId: meta.sessionId } : {}),
    step: step ?? meta.step ?? null,
    reason: rest.reason ?? null,
    tokensBefore: rest.tokensBefore ?? null,
    tokensAfter: rest.tokensAfter ?? null,
    ...rest,
  }
  if (before !== undefined) { entry.beforeSha256 = sha256(before); entry.beforeChars = String(before).length }
  if (after !== undefined) { entry.afterSha256 = sha256(after); entry.afterChars = String(after).length }
  return entry
}

let appender // resolved once: dsh's appendPluginRecord, or null
async function loadAppender() {
  try {
    const mod = await import('@deepseek-ai/dsh-session')
    return typeof mod.appendPluginRecord === 'function' ? mod.appendPluginRecord : null
  } catch {
    return null // ledger-exempt: the ledger itself; null selects the JSONL backend
  }
}
appender = await loadAppender()
/** Test seam: force a backend appender (or null for JSONL only). */
export function setAppender(fn) { appender = fn }
export function backendName() { return appender ? 'session-log' : 'jsonl' }

const stats = { written: 0, failed: 0, suppressed: 0 }
export function ledgerStats() { return { ...stats } }

export function safeId(id) {
  return String(id ?? '_global').replace(/[^\w.-]/g, '_').slice(0, 120) || '_global'
}
export function ledgerPath(sessionId) {
  return join(cognitexHome(), 'ledger', `${safeId(sessionId)}.jsonl`)
}

/** JSON.stringify that survives circular refs and bigints (a ledger line must always be writable). */
function safeJson(value) {
  const seen = new WeakSet()
  return JSON.stringify(value, (_k, v) => {
    if (typeof v === 'bigint') return String(v)
    if (v !== null && typeof v === 'object') {
      if (seen.has(v)) return '[circular]'
      seen.add(v)
    }
    return v
  })
}

/** Per-session ledger file cap; past it the file rotates to `<id>.jsonl.1` (one generation kept). */
let ledgerMaxBytes = 10 * 1024 * 1024
export function setLedgerMaxBytes(n) { ledgerMaxBytes = n }

function appendJsonl(sessionId, entry) {
  const path = ledgerPath(sessionId)
  let size = 0
  try { size = statSync(path).size } catch { /* ledger-exempt: absent file = size 0 */ }
  if (size >= ledgerMaxBytes) {
    try { renameSync(path, `${path}.1`) } catch { /* ledger-exempt: rotation is best effort; the append below still happens */ }
  }
  appendSafe(path, safeJson(entry) + '\n')
}

/** Standard payload for `record(session, 'error', ...)`: where it failed, the message, the errno code. */
export function errData(where, error, extra = {}) {
  return {
    reason: 'caught-error', where,
    error: error instanceof Error ? error.message : String(error),
    ...(error?.code !== undefined ? { code: String(error.code) } : {}),
    ...extra,
  }
}

// A failing step-hook would write the same error every step. Identical errors
// (session + where + message) are written the 1st, 2nd, 3rd time and then at
// 10, 100, 1000... with the running count in `repeats`; the rest are only
// counted (stats.suppressed), so the ledger stays readable but nothing is lost.
const errorCounts = new Map()
const ERROR_KEYS_MAX = 1024
function errorRepeat(session, data) {
  const key = `${session?.id}|${data?.where}|${data?.error}`
  const n = (errorCounts.get(key) ?? 0) + 1
  errorCounts.delete(key)
  errorCounts.set(key, n)
  if (errorCounts.size > ERROR_KEYS_MAX) errorCounts.delete(errorCounts.keys().next().value)
  return n <= 3 || [10, 100, 1000, 10000].includes(n) ? n : 0
}

/**
 * Append one intervention entry. Never throws. `session` may be null for
 * process-level events (they go to `_global.jsonl`).
 * @param {{ id?: string } | null | undefined} session
 * @param {string} kind
 * @param {Record<string, unknown>} [data]
 * @returns {boolean} whether an entry was durably written
 */
export function record(session, kind, data = {}) {
  let entry
  try {
    if (kind === 'error') {
      const n = errorRepeat(session, data)
      if (n === 0) { stats.suppressed += 1; return true }
      if (n > 1) data = { ...data, repeats: n }
    }
    entry = formatEntry(kind, data, { sessionId: session?.id, step: lastStep.get(session?.id) })
    if (appender && session && typeof session.append === 'function') {
      try {
        appender(session, LEDGER_RECORD_TYPE, entry)
        stats.written += 1
        return true
      } catch { /* ledger-exempt: the ledger itself; falls through to the JSONL backend */ }
    }
    appendJsonl(session?.id, { ...entry, backend: 'jsonl' })
    stats.written += 1
    return true
  } catch {
    stats.failed += 1 // ledger-exempt: nowhere left to record a ledger failure; counted in ledgerStats()
    return false
  }
}
