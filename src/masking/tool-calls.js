import { record, errData } from '../infra/ledger.js'

/** `{ name, args }` for every tool call on the surface, by call id. */
export function toolCallsById(session) {
  const calls = new Map()
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (event?.type !== 'assistant/message') continue
    const message = session.deriveEventMessage(event)
    for (const block of message?.content ?? []) {
      if (block?.type !== 'tool-call') continue
      let args
      try {
        args = typeof block.arguments === 'string' ? JSON.parse(block.arguments) : block.arguments
      } catch (error) {
        record(null, 'error', errData('toolCallsById: unparseable tool-call arguments', error, { callId: block.id }))
        args = undefined
      }
      calls.set(block.id, { name: block.name, args })
    }
  }
  return calls
}

export function callIdOf(message) {
  return message?.toolCallId ?? message?.source?.callId
}

/**
 * The tool name a tool-result message belongs to, resolved through a
 * `toolCallsById` map built once per scan (a result message does not carry
 * the name reliably; its `toolCallId` does). `undefined` when the call is not
 * in the map — call this inside a loop so the surface is not re-scanned per
 * result.
 * @param {Map<string, { name?: string }>} calls - result of `toolCallsById`.
 * @param {any} message - the tool-result message.
 */
export function toolNameForCalls(calls, message) {
  const id = callIdOf(message)
  return id === undefined ? undefined : calls.get(id)?.name
}

/** The text blocks of a message, joined with newlines. */
export function textOf(message) {
  return (message?.content ?? []).filter(b => b?.type === 'text').map(b => b.text).join('\n')
}
