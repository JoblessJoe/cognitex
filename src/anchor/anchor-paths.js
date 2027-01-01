import { join } from 'node:path'

/**
 * The anchor file path for a session id.
 * @param {string} dir anchor directory (e.g. ~/.dsh/anchors)
 * @param {string} sessionId
 */
export function anchorPath(dir, sessionId) {
  // Session ids are filesystem-safe in dsh, but be defensive anyway.
  const safe = String(sessionId).replace(/[^a-zA-Z0-9._-]/g, '_')
  return join(dir, `${safe}.md`)
}

/** Where `agent`'s task-anchor file lives, given the anchor settings. */
export function anchorPathFor(anchorSettings, agent) {
  return anchorPath(anchorSettings.dir, agent.session.id)
}
