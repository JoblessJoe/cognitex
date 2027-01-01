import { errData, record } from '../infra/ledger.js'

// Operator notices (2026-12-26 scan, INVISIBLE-OUTPUTS): things the plugin
// wants the OPERATOR to see — a safety feature died, a write failed,
// compaction got more aggressive than configured. Log-only `warn()` never
// reaches chat, so these are also queued and appended to the next tool result
// of the owning session as one labeled `[cognitex notice …]` block: the same
// transparent content-append the nudges use. Module-scoped like everything
// else here, so notices survive a settings remount. Telemetry (info()) stays
// log-only on purpose.
const pendingNotices = new Map() // session id -> [text]
const pendingGlobalNotices = [] // process-level notices with no owning session
export function queueNotice(session, msg) {
  const text = String(msg).replace(/^cognitex:\s*/, '')
  const id = session?.id
  const list = id ? (pendingNotices.get(id) ?? []) : pendingGlobalNotices
  if (list.length >= 5) {
    // A stuck warning loop must not flood chat; the overflow is counted and
    // ledgered, and the count rides on the next delivered block.
    droppedNotices.set(id ?? GLOBAL_NOTICE_KEY, (droppedNotices.get(id ?? GLOBAL_NOTICE_KEY) ?? 0) + 1)
    record(session, 'notice', { reason: 'dropped-queue-full', text })
    return
  }
  list.push(text)
  if (id) pendingNotices.set(id, list)
  record(session, 'notice', { reason: 'queued', text })
}
export const GLOBAL_NOTICE_KEY = '\u0000global'
const droppedNotices = new Map() // session id | GLOBAL_NOTICE_KEY -> notices dropped past the cap since the last delivery
function formatNotices(list, dropped = 0) {
  const more = dropped > 0 ? ` (+${dropped} more notices dropped; see the cognitex ledger)` : ''
  return `[cognitex notice — plugin events you should see: ${list.join(' | ')}${more}]`
}
/** Pending notices of `session` (plus process-level ones) as one labeled block, or undefined. Does not drain. */
export function deliverNotices(session) {
  const id = session?.id
  const list = id ? pendingNotices.get(id) : undefined
  if (list?.length) {
    pendingNotices.delete(id)
    const dropped = droppedNotices.get(id) ?? 0
    droppedNotices.delete(id)
    return { text: formatNotices(list, dropped), count: list.length, dropped }
  }
  if (pendingGlobalNotices.length) {
    const dropped = droppedNotices.get(GLOBAL_NOTICE_KEY) ?? 0
    droppedNotices.delete(GLOBAL_NOTICE_KEY)
    const items = pendingGlobalNotices.splice(0)
    return { text: formatNotices(items, dropped), count: items.length, dropped }
  }
  return undefined
}
export function takeNotices(session) {
  return deliverNotices(session)?.text
}
/**
 * The agent went idle: any notice still queued has no tool result to ride on
 * until the next turn. Ledger them now (a reviewer sees them even if the chat
 * ends here); they stay queued and are still delivered on the next result.
 */
export function flushNoticesAtIdle(session) {
  const id = session?.id
  const list = id ? pendingNotices.get(id) : undefined
  const dropped = droppedNotices.get(id) ?? 0
  if (!list?.length && dropped === 0) return
  record(session, 'notice', { reason: 'undelivered-at-idle', count: list?.length ?? 0, dropped, text: (list ?? []).join(' | ') })
}
