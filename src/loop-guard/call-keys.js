/** Collapse the trivial string drift that defeats exact matching. */
export function normalizeValue(value) {
  if (typeof value === 'string') {
    // Whitespace inside quoted strings is data (`grep 'a  b'` != `grep 'a b'`).
    return value
      .split(/("(?:[^"\\]|\\.)*"|'[^']*')/)
      .map((part, i) => (i % 2 ? part : part.replace(/\s+/g, ' ')))
      .join('')
      .replace(/^\.\//, '')       // leading ./ is the same path
      .replace(/[;\s]*(&&|\|\||;|\|)?\s*$/, '') // trailing ; && || | and spaces
      .trim()
  }
  if (Array.isArray(value)) return value.map(normalizeValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, normalizeValue(value[k])]))
  }
  return value
}

const canon = v => JSON.stringify(v)
// `description` is free text the model rewrites on every bash call; it must not make identical commands look different.
const keyArgs = (name, args) => {
  if (name === 'bash' && args && typeof args === 'object' && 'description' in args) { const { description: _d, ...rest } = args; return rest }
  return args
}
export const rawKey = (name, args) => `${name}\u0000${canon(sortKeys(keyArgs(name, args)))}`
export const nearKey = (name, args) => `${name}\u0000${canon(normalizeValue(keyArgs(name, args)))}`

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys)
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map(k => [k, sortKeys(v[k])]))
  return v
}
