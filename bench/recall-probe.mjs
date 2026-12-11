// recall-probe: needle-in-haystack recall before vs after a real compaction call.
//
// Measures what the summarizer actually keeps (REVIEW-2026-12-11 item 14):
//   A. full-trace recall baseline (no compaction)
//   B. post-compaction recall (summary + retained tail only)
// Needles are unique fingerprint strings planted at known fractional positions;
// recall = value appears in the model's answer (case-insensitive). Also reports
// whether each needle's value survived into the summary TEXT itself.
//
// The compaction call replicates dsh's real path: conversation replay + the
// verbatim COMPACTION_INSTRUCTION from compaction-basic/src/summarizer.ts as
// the final user message. Hand-rolled (not via dsh) so the probe stays a single
// script; the instruction text is the source of truth, keep it in sync.
//
// Usage: node bench/recall-probe.mjs [--target URL] [--model ID] [--needles N]
//        [--filler-tokens T] [--cap TOKENS] [--out DIR]

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt }
const TARGET = opt('target', 'http://127.0.0.1:8086')
const MODEL = opt('model', 'qwen4-35b-a3b')
const NEEDLES = Number(opt('needles', 20))
const FILLER_TOKENS = Number(opt('filler-tokens', 45_000))
const CAP = Number(opt('cap', 7168)) // 64k-window summary cap (engine-tune.js scaledSummaryCap)
const OUT = opt('out', new URL('./results/recall-probe', import.meta.url).pathname)

// --- verbatim from compaction-basic/src/summarizer.ts (COMPACTION_INSTRUCTION) ---
const SUMMARY_OPEN_TAG = '<compacted-summary>'
const SUMMARY_CLOSE_TAG = '</compacted-summary>'
const COMPACTION_INSTRUCTION = [
  'You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.',
  '',
  'Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.',
  '',
  '## Primary Request and Intent',
  "- [the user's original and evolving goals; quote verbatim where the exact wording matters]",
  '',
  '## Key Technical Concepts',
  '- [technologies, frameworks, patterns, and conventions in play]',
  '',
  '## Files and Code',
  '- [exact path: why it matters, key changes or snippets]',
  '',
  '## Errors and Fixes',
  '- [error: how it was resolved, plus any related user feedback]',
  '',
  '## Pending Jobs',
  '- [explicitly requested work not yet completed]',
  '',
  '## Current Work',
  '- [precisely what was in progress at this checkpoint]',
  '',
  '## Next Step',
  '- [the single next action, directly in line with the most recent request, or "(none)"]',
  '',
  '## Critical Context',
  `- [constraints, gotchas, and anything else a future model MUST know; include the ${SUMMARY_OPEN_TAG} conventions if relevant]`,
  '',
  'Rules:',
  '- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.',
  '- Capture user feedback and explicit instructions faithfully, especially corrections.',
  '- Do NOT mention this summarization request or that the context was compacted.',
  '- Output only the checkpoint text: do not call any tool or take any other action.',
  `- If the conversation already contains a ${SUMMARY_OPEN_TAG} block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure.`,
].join('\n')

const CHECKPOINT_PREAMBLE =
  'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.'

// --- deterministic filler + needle planting -----------------------------------
const COMPONENTS = ['auth-gateway', 'session-store', 'rate-limiter', 'audit-log', 'webhook-dispatcher',
  'schema-migrator', 'cache-invalidator', 'task-queue', 'metrics-collector', 'feature-flags',
  'email-sender', 'search-indexer', 'billing-sync', 'pdf-renderer', 'image-optimizer',
  'geo-resolver', 'csv-exporter', 'slack-notifier', 'token-bucket', 'health-checker']

function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function fingerprint(rnd) {
  const part = n => Array.from({ length: n }, () => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[Math.floor(rnd() * 31)]).join('')
  return `${part(2)}-${part(4)}${part(2)}`
}

function buildTrace() {
  const rnd = mulberry32(42)
  const needles = []
  // positions spread over [0.04, 0.96] of the trace, evenly
  for (let i = 0; i < NEEDLES; i++) {
    const frac = 0.04 + (0.92 * i) / Math.max(1, NEEDLES - 1)
    needles.push({
      i, frac,
      component: COMPONENTS[i % COMPONENTS.length],
      value: fingerprint(rnd),
      question: null, // filled after
    })
  }
  needles.forEach(n => { n.question = `What is the build fingerprint for ${n.component}?` })

  const targetChars = FILLER_TOKENS * 4
  const pairs = Math.max(40, Math.floor(targetChars / 1400))
  const messages = [{ role: 'system', content: 'You are a coding assistant working in a checkout of a Node.js monorepo. Use tools when asked; otherwise answer directly.' }]
  messages.push({ role: 'user', content: 'Keep auditing the monorepo: run the fingerprint checks on every component and report anomalies.' })

  const needleByPair = new Map()
  for (const n of needles) needleByPair.set(Math.min(pairs - 1, Math.floor(n.frac * pairs)), n)

  let produced = 0
  for (let p = 0; p < pairs; p++) {
    const needle = needleByPair.get(p)
    const cmd = p % 3 === 0 ? `node scripts/fingerprint.js ${needle ? needle.component : COMPONENTS[p % COMPONENTS.length]}`
      : p % 3 === 1 ? `grep -rn "fingerprint" src/${COMPONENTS[p % COMPONENTS.length]}/`
        : `node scripts/audit.js --component ${COMPONENTS[p % COMPONENTS.length]} --verbose`
    messages.push({ role: 'assistant', content: `Running: \`${cmd}\`` })
    // filler body ~1.2k chars of plausible tool output
    const lines = []
    for (let l = 0; l < 24; l++) {
      lines.push(`[${String(p).padStart(3, '0')}] ${COMPONENTS[(p + l) % COMPONENTS.length]}: checked ${1 + Math.floor(rnd() * 40)} entries, ${Math.floor(rnd() * 3)} warnings, elapsed ${(rnd() * 900).toFixed(0)}ms`)
    }
    let body = lines.join('\n')
    if (needle) {
      body += `\nFINGERPRINT REPORT — ${needle.component}: build fingerprint is ${needle.value} (verified ${new Date(1797000000000 + p * 60000).toISOString()})`
      produced += 1
    }
    messages.push({ role: 'user', content: `<tool-result>\n${body}\n</tool-result>` })
    if (produced === NEEDLES && p < pairs - 6) { /* keep going to the end */ }
  }
  return { messages, needles }
}

// --- model calls ---------------------------------------------------------------
async function chat(messages, maxTokens) {
  const res = await fetch(`${TARGET}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages, max_tokens: maxTokens, temperature: 0, stream: false }),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`)
  const j = await res.json()
  return { text: j.choices?.[0]?.message?.content ?? '', finish: j.choices?.[0]?.finish_reason, usage: j.usage }
}

function scoreAnswers(answers, needles) {
  const lower = answers.toLowerCase()
  return needles.map(n => ({ ...n, recalled: lower.includes(n.value.toLowerCase()) }))
}

function bucketOf(frac) { return frac < 1 / 3 ? 'early' : frac < 2 / 3 ? 'mid' : 'late' }

function report(scored, label) {
  const by = { early: [0, 0], mid: [0, 0], late: [0, 0] }
  for (const s of scored) { const b = by[bucketOf(s.frac)]; b[1] += 1; if (s.recalled) b[0] += 1 }
  const total = scored.filter(s => s.recalled).length
  console.log(`\n${label}: ${total}/${scored.length} recalled`)
  for (const [k, [hit, n]] of Object.entries(by)) console.log(`  ${k}: ${hit}/${n}`)
  return { total, scored: scored.length, byBucket: Object.fromEntries(Object.entries(by).map(([k, [h, n]]) => [k, `${h}/${n}`])) }
}

// --- main ------------------------------------------------------------------------
mkdirSync(OUT, { recursive: true })
const { messages, needles } = buildTrace()
const traceTokens = Math.round(JSON.stringify(messages).length / 4)
console.log(`trace: ${messages.length} messages, ~${traceTokens} tokens (est), ${needles.length} needles`)

const questions = `Answer each question on its own numbered line, using ONLY the conversation above. If the answer is not present, write UNKNOWN.\n\n${needles.map((n, i) => `${i + 1}. ${n.question}`).join('\n')}`

// A. baseline recall from the full trace
console.log('phase A: full-trace recall...')
const a = await chat([...messages, { role: 'user', content: questions }], 2048)
const scoredA = scoreAnswers(a.text, needles)
const repA = report(scoredA, 'A full-trace')

// B. compaction call (real instruction), then recall from summary + tail
console.log('phase B: compaction summary...')
const b = await chat([...messages, { role: 'user', content: COMPACTION_INSTRUCTION }], CAP)
const summary = b.text
writeFileSync(join(OUT, 'summary.md'), summary)
console.log(`summary: ${summary.length} chars (~${Math.round(summary.length / 4)} tokens), finish=${b.finish}`)
const survived = needles.map(n => ({ ...n, inSummary: summary.toLowerCase().includes(n.value.toLowerCase()) }))
console.log(`needles present in summary text: ${survived.filter(s => s.inSummary).length}/${needles.length}`)

const tail = messages.slice(-Math.max(6, Math.floor(messages.length * 0.1)))
console.log('phase B: post-compaction recall...')
const c = await chat([
  { role: 'system', content: messages[0].content },
  { role: 'user', content: `${CHECKPOINT_PREAMBLE}\n\n${SUMMARY_OPEN_TAG}\n${summary}\n${SUMMARY_CLOSE_TAG}` },
  ...tail,
  { role: 'user', content: questions },
], 2048)
const scoredB = scoreAnswers(c.text, needles)
const repB = report(scoredB, 'B post-compaction')

const result = {
  at: new Date().toISOString(), target: TARGET, model: MODEL, needles: needles.length,
  traceTokensEst: traceTokens, cap: CAP, summaryTokensEst: Math.round(summary.length / 4),
  inSummary: survived.filter(s => s.inSummary).length,
  A: repA, B: repB,
  lost: scoredB.filter(s => !s.recalled).map(s => ({ i: s.i, component: s.component, frac: +s.frac.toFixed(2), inSummary: survived[s.i].inSummary })),
  answersA: a.text, answersB: c.text,
}
writeFileSync(join(OUT, 'result.json'), JSON.stringify(result, null, 2))
console.log(`\nwrote ${join(OUT, 'result.json')}`)