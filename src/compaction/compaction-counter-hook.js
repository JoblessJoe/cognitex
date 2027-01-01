import { errData, record } from '../infra/ledger.js'
import { chats } from '../pool/live-chats.js'
import { noteCompaction } from '../state/compaction-counts.js'

/**
 * Per-session compaction counter: EVERY successful `compaction/end` bumps
 * it (same event the anchor's compactedFlag rides — core appends it for
 * safe-point, compact_now, and emergency compactions alike; failed ones
 * carry `data.error` and rewrote nothing). Deliberately OUTSIDE the
 * anchor block so the count survives `anchor.enabled: false`.
 */
export function registerCompactionCounter(runtime) {
  const { ctx } = runtime
  ctx.on('session/event', (session, event) => {
    try {
      const chat = chats.get(session.id)
      if (chat) chat.at = Date.now()
      if (event?.type !== 'compaction/end' || event.data?.error) return
      const count = noteCompaction(session.id)
      record(session, 'compaction-end', { reason: 'compaction/end observed', count })
    } catch (error) {
      record(session, 'error', errData('compaction counter', error))
    }
  }, { global: true })
}
