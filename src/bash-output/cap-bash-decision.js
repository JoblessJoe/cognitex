import { record } from '../infra/ledger.js'
import { capBashText } from '../masking/reads.js'
import { saveFullOutput } from './full-output-store.js'

/**
 * The pure half of the bash-cap hook: decide whether `decision` (an accepted
 * bash/job_output result) should be capped, and return the capped decision or
 * the original untouched. Never throws: a missing or non-array `content` (or a
 * `capBashText` that yields nothing) just returns the decision as-is, so the
 * hook can rely on it and still wrap the call in a try/catch as a backstop.
 * @param {{ name?: string, callId?: string, agent?: { session?: { id?: string } } }} exec
 * @param {{ isError?: boolean, content?: unknown }} result
 * @param {any} decision
 * @param {{ maxChars: number, mode: string, patterns?: RegExp }} options
 * @returns {any} the (possibly capped) decision
 */
export function capBashDecision(exec, result, decision, options) {
  const isBash = exec?.name === 'bash' || exec?.name === 'job_output'
  if (!isBash || decision?.kind !== 'accept' || decision.value !== undefined) return decision
  const content = decision.content ?? result?.content
  if (!Array.isArray(content)) return decision
  const text = content.filter(b => b?.type === 'text').map(b => b.text).join('\n')
  if (text.length <= options.maxChars) return decision
  const saved = saveFullOutput(exec.agent?.session, exec.callId, text)
  const capped = capBashText(text, options.maxChars, saved?.path, {
    mode: options.mode,
    ...(options.patterns !== undefined ? { patterns: options.patterns } : {}),
  })
  if (capped === undefined) {
    record(exec.agent?.session, 'bash-cap', { reason: 'cap-not-applied', callId: exec.callId, tool: exec.name, chars: text.length })
    return decision
  }
  record(exec.agent?.session, 'bash-cap', {
    reason: saved ? 'capped' : 'capped-full-output-not-saved', ...(result?.isError ? { isError: true } : {}), ...(saved?.truncated ? { fullOutputTruncated: true, fullOutputOriginalBytes: saved.originalBytes } : {}), callId: exec.callId, tool: exec.name, mode: options.mode,
    before: text, after: capped, fullOutputPath: saved?.path ?? null, fullOutputBytes: saved?.bytes ?? null, fullOutputSha256: saved?.sha256 ?? null,
  })
  return { ...decision, content: [{ type: 'text', text: capped }, ...content.filter(b => b?.type !== 'text')] }
}
