import { DEFAULT_READ_TOOLS, DEFAULT_WRITE_TOOLS, isReadToolName, isWriteToolName } from './tool-names.js'
import { callIdOf, textOf, toolCallsById } from './tool-calls.js'
import { normalizePath, readRange } from './read-range.js'

/**
 * Read results whose content a later read (covering the same lines) or a
 * later `write` of the same path has made outdated, oldest first.
 * @param {any} session - `{ surface: { nodes }, eventAt, deriveEventMessage }`.
 * @param {{ minChars: number, readTools?: string[], writeTools?: string[], isMasked: (blocks: any[], event: any, session: any) => boolean, cwd?: string }} options
 * @returns {{ seq: number, event: any, message: any, path: string, range: { first: number, last: number } | undefined, reason: 'reread' | 'rewritten' }[]}
 */
export function supersededReads(session, { minChars, readTools = DEFAULT_READ_TOOLS, writeTools = DEFAULT_WRITE_TOOLS, isMasked, cwd }) {
  cwd ??= session.cwd ?? session.header?.cwd
  const calls = toolCallsById(session)
  const nodes = [...session.surface.nodes]
  // Walk newest -> oldest, remembering what later reads/writes covered.
  const laterReads = new Map() // path -> ranges seen later
  const laterWrite = new Set() // paths written later
  const found = []
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const event = session.eventAt(nodes[i])
    if (event?.type !== 'tool/result') continue
    const message = session.deriveEventMessage(event)
    if (!message || message.isError) continue
    const call = calls.get(callIdOf(message))
    const raw = call?.args?.file_path
    if (typeof raw !== 'string') continue
    const path = normalizePath(raw, cwd)
    if (isWriteToolName(call.name, writeTools)) {
      laterWrite.add(path)
      continue
    }
    if (!isReadToolName(call.name, readTools)) continue
    const text = textOf(message)
    const range = readRange(text)
    const covered = range !== undefined
      && (laterReads.get(path) ?? []).some(r => r.first <= range.first && r.last >= range.last)
    const rewritten = laterWrite.has(path)
    if (range !== undefined) laterReads.set(path, [...(laterReads.get(path) ?? []), range])
    if (!covered && !rewritten) continue
    if (isMasked(message.content, event, session) || text.length < minChars) continue
    found.push({ seq: nodes[i], event, message, path, range, reason: covered ? 'reread' : 'rewritten' })
  }
  return found.reverse()
}
