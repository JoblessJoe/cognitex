import { MUTATING_TOOLS } from '../masking/tool-names.js'

/**
 * Tools whose success means the world changed: they clear the loop state.
 * `bash` is deliberately NOT here even though it can mutate: it is also the
 * most-used read/poll tool, and listing it would disable loop detection for
 * the class where small models actually loop. A repeated identical bash call
 * IS a loop (the deny reason tells the model how to change it materially);
 * a successful bash that changes the world clears the dead-end flags via
 * reportResult()'s soft clear (W11).
 */
const MUTATING = new Set(MUTATING_TOOLS)

// Obviously world-changing shell commands (conservative: a false positive only
// resets the loop state). Reads, test runs, `2>&1` and `> /dev/null` are not.
const BASH_MUTATING = [
  /\bsed\s+(?:-\S*\bi|-i|--in-place)/, /\bpatch\b/, /\bgit\s+(?:apply|checkout|restore|stash|reset|clean|commit|merge|rebase|pull|cherry-pick|mv|rm|am)\b/,
  /\btee\b/, /(?:^|[\s\w"'])>>?\s*[^\s&>]/, /(?:^|[;&|(\s])(?:mv|cp|rm|mkdir|touch|ln|chmod|chown|truncate)\s/,
  /\b(?:npm|pnpm|yarn|bun)\s+(?:install|i|add|remove|uninstall|ci|update|upgrade)\b/, /\bpip3?\s+(?:install|uninstall)\b/, /\b(?:apt|apt-get|brew|cargo)\s+(?:install|remove|add)\b/,
]
export function isMutatingBash(command) {
  if (typeof command !== 'string') return false
  const c = command.replace(/\d*>&\d+/g, '').replace(/&?>\s*\/dev\/null/g, '')
  return BASH_MUTATING.some(re => re.test(c))
}
export const isMutatingCall = (name, args) => MUTATING.has(name) || (name === 'bash' && isMutatingBash(args?.command))
