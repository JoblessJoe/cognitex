/**
 * A tiny append-only session double: events by seq, a surface of seqs, and
 * `append` honouring `surfaceOp: replace` the way dsh does.
 */
export function makeLiveSession(specs) {
  const events = []
  const surface = { nodes: [] }
  const push = (type, data, opts = {}) => {
    const event = { seq: events.length, type, data, ...(opts.sourceEventSeqs ? { sourceEventSeqs: opts.sourceEventSeqs } : {}) }
    events.push(event)
    const op = opts.surfaceOp
    if (op && op.op === 'replace') {
      const i = surface.nodes.indexOf(op.startSeq)
      surface.nodes.splice(i, 1, event.seq)
    } else if (type !== 'compaction/prune') {
      surface.nodes.push(event.seq)
    }
    return event
  }
  for (const spec of specs) push(spec.type, spec.data ?? {})
  return {
    surface,
    events,
    eventAt: seq => events[seq],
    deriveEventMessage: event => event.data.message,
    append: push,
  }
}
export const toolResult = text => ({ type: 'tool/result', data: { message: { role: 'tool', content: [{ type: 'text', text }] } } })
export const step = { type: 'assistant/message', data: { message: { role: 'assistant', content: [] } } }

/**
 * @param {{ type: string }[]} events - event at index i has seq i.
 * @returns {{ surface: { nodes: number[] }, eventAt: (seq: number) => { type: string } | undefined }}
 */
export function makeSession(events) {
  return {
    surface: { nodes: events.map((_, seq) => seq) },
    eventAt: seq => events[seq],
  }
}

export const alwaysBalanced = () => true
export const neverBalanced = () => false
