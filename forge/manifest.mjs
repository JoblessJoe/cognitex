// candidate manifest.json: one mechanism per candidate, stated before it is evaluated.
const SEAMS = ['prompt', 'hook', 'cognitex-module', 'tool-schema', 'config']
export function validateManifest(m) {
  const e = [], str = k => typeof m?.[k] === 'string' && m[k].trim()
  if (!str('id')) e.push('id required')
  if (m?.parent !== null && !str('parent')) e.push('parent required (null for the first candidate)')
  if (!SEAMS.includes(m?.seam)) e.push(`seam must be one of ${SEAMS}`)
  if (!str('hypothesis')) e.push('hypothesis required')
  for (const k of ['fix_tasks', 'regression_risk']) if (!Array.isArray(m?.[k])) e.push(`${k} must be an array`)
  if (!Number.isInteger(m?.lines_changed) || m.lines_changed < 0) e.push('lines_changed must be a non-negative integer')
  return e
}
