/**
 * Default tool names for the file-read housekeeping. dsh's fs tools are named
 * `read`/`write`, but a profile can alias or replace them — configurable via
 * `readTools`/`writeTools` so the cap never silently stops matching.
 */
export const DEFAULT_READ_TOOLS = ['read']
// dsh's fs mutators: `write` and `edit` both take `file_path`, so a read made
// stale by either is detected by supersededReads. `apply_patch` cannot be
// tracked (its args are a single `input` patch text, no file_path) — profiles
// that use it should add their own writeTools entry if they care.
// One list shared with the loop guard (bash-mutation.js): a successful call to any of these means
// the world changed. (apply_patch has no file_path, so supersededReads skips it.)
export const MUTATING_TOOLS = ['write', 'edit', 'multi_edit', 'apply_patch', 'notebook_edit']
export const DEFAULT_WRITE_TOOLS = MUTATING_TOOLS

/** Whether a call name is one of the file-read tools (case-insensitive). */
export function isReadToolName(name, readTools = DEFAULT_READ_TOOLS) {
  return typeof name === 'string' && readTools.some(t => t.toLowerCase() === name.toLowerCase())
}

/** Whether a call name is one of the file-write tools (case-insensitive). */
export function isWriteToolName(name, writeTools = DEFAULT_WRITE_TOOLS) {
  return typeof name === 'string' && writeTools.some(t => t.toLowerCase() === name.toLowerCase())
}
