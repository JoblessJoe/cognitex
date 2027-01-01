/** Section headings, in canonical file order. */
export const SEC_GOAL = 'Goal (verbatim — do not paraphrase)'
export const SEC_WHY = 'Why this task exists'
export const SEC_SUCCESS = 'Success criteria'
export const SEC_CURRENT = 'Current step'
export const SEC_DECISIONS = 'Key decisions'
export const SEC_UPDATED = 'Updated'
/** Bounded history of earlier goals (kept after a redirect; never injected). */
export const SEC_PREVIOUS = 'Previous goals'
export const PREVIOUS_GOALS_MAX = 5

export const SECTION_ORDER = [SEC_GOAL, SEC_WHY, SEC_SUCCESS, SEC_CURRENT, SEC_DECISIONS, SEC_UPDATED]

/**
 * Split an anchor file into ordered `{ name, body }` sections. Text before the
 * first `## ` heading is the preamble (kept, re-emitted first).
 * @param {string} text
 */
export function parseAnchorSections(text) {
  const lines = String(text ?? '').split('\n')
  const preamble = []
  /** @type {{name:string, body:string[]}[]} */
  const sections = []
  let cur = null
  for (const line of lines) {
    const m = /^##\s+(.*)$/.exec(line)
    if (m) {
      cur = { name: m[1].trim(), body: [] }
      sections.push(cur)
    } else if (cur) {
      cur.body.push(line)
    } else {
      preamble.push(line)
    }
  }
  return { preamble: preamble.join('\n').trim(), sections }
}

/** Look up a section's trimmed body by name (or '' if absent). */
export function sectionBody(sections, name) {
  const s = sections.find(x => x.name === name)
  return s ? s.body.join('\n').trim() : ''
}

export function pushSection(out, name, body) {
  out.push(`## ${name}`, body.trim(), '')
}

/**
 * Replace (or append) ONE section's body in an anchor file's text, keeping
 * every other section byte-identical and the canonical order. The Goal section
 * is refused here — it stays plugin-written and verbatim (the model may not
 * paraphrase its own goal; that is the failure the anchor exists to prevent).
 * Pure; used by the `anchor_update` tool (REVIEW-2026-12-16 F1). Unknown
 * section names are refused too, so the file's shape can never drift.
 * @param {string} text - the current anchor file text.
 * @param {string} name - one of SEC_WHY / SEC_SUCCESS / SEC_DECISIONS.
 * @param {string} body - the new section body (trimmed; may be '').
 * @returns {{ ok: true, text: string } | { ok: false, reason: string }}
 */
export function replaceAnchorSection(text, name, body) {
  const editable = new Set([SEC_WHY, SEC_SUCCESS, SEC_DECISIONS])
  if (!editable.has(name)) {
    return { ok: false, reason: `"${name}" is not an editable section; editable: ${[...editable].map(s => `"${s}"`).join(', ')}. The Goal section is verbatim and plugin-managed.` }
  }
  const { preamble, sections } = parseAnchorSections(text)
  if (!sections.some(s => s.name === name)) {
    return { ok: false, reason: `section "${name}" is not present in the anchor file` }
  }
  const out = []
  const preambleBody = preamble.replaceAll(/^#\s*Task anchor\s*$/gm, '').trim()
  if (preambleBody) out.push(preambleBody, '')
  out.push(`# Task anchor`, '')
  for (const section of SECTION_ORDER) {
    const value = section === name ? String(body).trim() : sectionBody(sections, section)
    pushSection(out, section, value ?? '')
  }
  // Non-canonical sections survive too (2026-12-27 review), same rule as
  // renderAnchorFile.
  for (const section of sections) {
    if (!SECTION_ORDER.includes(section.name)) pushSection(out, section.name, section.body.join('\n').trim())
  }
  return { ok: true, text: out.join('\n') + '\n' }
}

