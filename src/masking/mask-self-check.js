import { errData, record } from '../infra/ledger.js'
import { queueNotice } from '../state/operator-notices.js'
import { liveRecallIds } from './mask-markers.js'

/**
 * First-use integrity self-check (S5): after the first mask in this mount,
 * every hidden result must be both live as a marker and recoverable (original
 * event still in the log). If not, masking switches itself off.
 */
export function createMaskSelfCheck() {
  let checked = false
  let broken = false
  return {
    isBroken: () => broken,
    check(session, result) {
      if (checked || !(result?.masked > 0)) return
      checked = true
      try {
        const live = new Set(liveRecallIds(session, { max: Number.MAX_SAFE_INTEGER }))
        const bad = result.items.filter(i => !live.has(String(i.seq)) || !session.eventAt(i.seq)).map(i => i.seq)
        if (bad.length === 0) { record(session, 'compat', { reason: 'mask-selfcheck-ok', count: result.items.length }); return }
        broken = true
        record(session, 'compat', { reason: 'mask-selfcheck-failed', badSeqs: bad.slice(0, 20), count: bad.length })
        queueNotice(session, 'cognitex: masking self-check failed (hidden output not recoverable); masking is OFF for this run.')
      } catch (error) {
        broken = true
        record(session, 'error', errData('mask self-check', error))
      }
    },
  }
}
