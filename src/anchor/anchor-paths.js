import { anchorPath } from './anchor.js'

/** Where `agent`'s task-anchor file lives, given the anchor settings. */
export function anchorPathFor(anchorSettings, agent) {
  return anchorPath(anchorSettings.dir, agent.session.id)
}
