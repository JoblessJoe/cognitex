import { expireBusy } from '../context/shared-pool.js'
import { record } from '../infra/ledger.js'

// Every chat and subagent in this process, by session id, and whether it is
// running. WeakRef: a closed chat's session can still be garbage-collected.
// Module-scoped (W13) so it survives a settings remount.
export const chats = new Map() // session id -> { ref: WeakRef<agent>, busy, at: last event time (ms) }

/** The chats whose agent is still alive (and marks ghost-busy ones idle). */
export function liveChats() {
  expireBusy(chats, Date.now(), undefined, (id, idleMs) => {
    record(chats.get(id)?.ref.deref()?.session ?? null, 'chat-busy-expired', { reason: 'no-event-within-ttl', chatId: id, idleMs })
  })
  const out = []
  for (const [id, chat] of chats) {
    const agent = chat.ref.deref()
    if (agent) out.push({ id, agent, busy: chat.busy })
    else chats.delete(id)
  }
  return out
}
