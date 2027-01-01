/** Trim `text` and cut it at `max` characters with a visible marker. */
export function truncate(text, max) {
  const t = String(text).trim()
  return t.length <= max ? t : `${t.slice(0, max)} … [truncated]`
}

/** One line of `text` (markdown bullet and list placeholders stripped), cut at `max`; '' for an empty or placeholder body. */
export function oneLine(text, max) {
  const t = String(text ?? '').replace(/\s+/g, ' ').replace(/^-\s*/, '').trim()
  if (!t || t.startsWith('_(none') || t.startsWith('_(no ') || t.startsWith('_(unavailable')) return ''
  return t.length <= max ? t : `${t.slice(0, max)}…`
}
