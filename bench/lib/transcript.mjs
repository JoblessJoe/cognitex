// Reads a dsh session transcript (zstd JSONL) and distills the numbers the report needs.
import { execFileSync } from 'node:child_process'
import { readdirSync, statSync, existsSync } from 'node:fs'
import { join, basename } from 'node:path'

export function findSession(dshHome, workdir) {
  const root = join(dshHome, 'sessions')
  const tag = basename(workdir)
  const dir = readdirSync(root).find(d => d.includes(tag))
  if (!dir) return null
  const sessions = readdirSync(join(root, dir)).map(s => join(root, dir, s)).filter(s => existsSync(join(s, 'session.v4.jsonl.zstd')) || readdirSync(s).some(f => f.endsWith('.zstd')))
  // main session = the biggest transcript (title / helper sessions are tiny)
  const file = s => join(s, readdirSync(s).find(f => f.endsWith('.zstd')))
  return sessions.map(file).sort((a, b) => statSync(b).size - statSync(a).size)[0] ?? null
}

export function readEvents(file) {
  const out = execFileSync('zstd', ['-dc', file], { maxBuffer: 1 << 30 }).toString()
  return out.split('\n').filter(Boolean).map(l => JSON.parse(l))
}

const text = m => (m?.content ?? []).map(c => c.text ?? '').join('')
const args = c => { try { return JSON.parse(c.data.arguments) } catch { return {} } }
export const norm = s => String(s).replace(/\s+/g, ' ').replace(/[;&|\s]+$/, '').replace(/^\.\//, '').trim()

export function analyze(events) {
  const m = { steps: 0, outputTokens: 0, uncachedInput: 0, promptPeak: 0, promptSum: 0, compactions: 0, masked: 0, recalls: 0, pruned: 0,
    anchorInjections: 0, guardWarn: 0, guardDeny: 0, toolCalls: 0, toolResultChars: 0, dupCalls: 0, maxRepeat: 0, durationS: 0, stepSecondsMean: 0 }
  const prompts = [], calls = new Map(), stepT = []
  let t0, t1, lastStart
  for (const e of events) {
    t0 ??= e.time; t1 = e.time
    const d = e.data ?? {}
    if (e.type === 'step/start') lastStart = e.time
    if (e.type === 'step/end' && lastStart) stepT.push((e.time - lastStart) / 1000)
    if (e.type === 'assistant/message' && d.usage) {
      m.steps++
      const p = (d.usage.inputTokens ?? 0) + (d.usage.cacheReadTokens ?? 0) + (d.usage.cacheWriteTokens ?? 0)
      prompts.push(p); m.promptSum += p
      m.uncachedInput += d.usage.inputTokens ?? 0
      m.outputTokens += d.usage.outputTokens ?? 0
    }
    if (/compaction\/(end|done|complete)/.test(e.type) || e.type === 'compaction/checkpoint') m.compactions++
    if (e.type === 'compaction/prune') m.pruned++
    if (e.type === 'tool/call') {
      m.toolCalls++
      const a = args(e), key = `${d.name}:${norm(a.command ?? a.pattern ?? a.file_path ?? JSON.stringify(a))}`
      if (d.name === 'recall_output') m.recalls++
      if (!['write', 'edit'].includes(d.name)) { const n = (calls.get(key) ?? 0) + 1; calls.set(key, n); if (n > 1) m.dupCalls++; m.maxRepeat = Math.max(m.maxRepeat, n) }
    }
    if (e.type === 'tool/result') {
      const t = text(d.message)
      m.toolResultChars += t.length
      if (t.includes('[cognitex: older tool output hidden') || d.message?.source?.kind === 'cognitex') m.masked++
      if (/loop-guard note/.test(t)) m.guardWarn++
      if (/loop-guard: this .* NOT executed|One more identical call|blocked/.test(t) && /loop-guard/.test(t)) m.guardDeny++
    }
    if (d.message?.source?.kind === 'cognitex-anchor' || d.source?.kind === 'cognitex-anchor') m.anchorInjections++
  }
  m.promptPeak = Math.max(0, ...prompts)
  m.promptMean = prompts.length ? m.promptSum / prompts.length : 0
  m.durationS = ((t1 ?? 0) - (t0 ?? 0)) / 1000
  m.stepSecondsMean = stepT.length ? stepT.reduce((a, b) => a + b, 0) / stepT.length : 0
  m.promptSeries = prompts
  return m
}

export function finalText(events) {
  const msgs = events.filter(e => e.type === 'assistant/message')
  return text(msgs.at(-1)?.data?.message)
}
export function bashCommands(events) {
  return events.filter(e => e.type === 'tool/call' && e.data.name === 'bash').map(e => String(args(e).command ?? ''))
}

/**
 * Deep per-step view for analysis (kept in runs.jsonl so you never need to reopen a transcript for the
 * common questions): one row per model step, every compaction/prune event, every cognitex intervention.
 */
export function deep(events) {
  const stepRows = [], interventions = [], compactionEvents = [], eventTypes = {}, edits = []
  let cur = null, comp = 0
  for (const e of events) {
    eventTypes[e.type] = (eventTypes[e.type] ?? 0) + 1
    const d = e.data ?? {}
    if (e.type === 'step/start') cur = { step: d.step, turn: d.turn, t: e.time, tools: [], resultChars: 0, compactionsBefore: comp }
    if (e.type === 'assistant/message' && d.usage && cur) {
      cur.prompt = (d.usage.inputTokens ?? 0) + (d.usage.cacheReadTokens ?? 0) + (d.usage.cacheWriteTokens ?? 0)
      cur.cached = d.usage.cacheReadTokens ?? 0; cur.out = d.usage.outputTokens ?? 0
      const rt = (d.message?.content ?? []).filter(c => c.type === 'reasoning' || c.type === 'thinking').map(c => c.text ?? c.thinking ?? '').join('\n')
      cur.reasoningChars = rt.length; cur.hes = (rt.match(HESITATION) ?? []).length
    }
    if (e.type === 'tool/call' && cur) {
      const a = args(e)
      cur.tools.push({ name: d.name, arg: String(a.command ?? a.pattern ?? a.file_path ?? '').slice(0, 160) })
      if (['edit', 'write'].includes(d.name) && a.file_path) edits.push({ step: cur.step, file: a.file_path, prompt: cur.prompt, compactionsBefore: comp })
    }
    if (e.type === 'tool/result' && cur) {
      const t = text(d.message); cur.resultChars += t.length
      for (const [re, kind] of [[/loop-guard note/, 'guard-warn'], [/loop-guard:.*NOT executed|loop-guard: .*blocked/s, 'guard-deny'], [/\[cognitex: older tool output hidden/, 'masked']])
        if (re.test(t)) interventions.push({ kind, step: cur.step, snippet: t.slice(0, 240) })
    }
    if (d.message?.source?.kind?.startsWith?.('cognitex') || d.source?.kind?.startsWith?.('cognitex'))
      interventions.push({ kind: d.message?.source?.kind ?? d.source.kind, step: cur?.step, snippet: JSON.stringify(d.message?.content ?? d.content ?? '').slice(0, 300) })
    if (/compaction|prune|summar/i.test(e.type) && !/^session\/title/.test(e.type)) {
      if (/compaction\/(end|done|complete)|checkpoint/.test(e.type)) comp++
      compactionEvents.push({ type: e.type, step: cur?.step, t: e.time, data: JSON.stringify(d).slice(0, 1500) })
    }
    if (e.type === 'step/end' && cur) { cur.seconds = (e.time - cur.t) / 1000; stepRows.push(cur); cur = null }
  }
  return { stepRows, interventions, compactionEvents, eventTypes, edits }
}

// ---- focus / overthinking ------------------------------------------------------------------
const reasoningOf = m => (m?.content ?? []).filter(c => c.type === 'reasoning' || c.type === 'thinking').map(c => c.text ?? c.thinking ?? '').join('\n')
// self-doubt / restart phrases ("actually wait, let me rethink this...")
export const HESITATION = /\bwait\b|\bactually[, ]|\bhmm+\b|\bhold on\b|let me (?:re-?think|re-?consider|re-?check|double[- ]check|re-?read|re-?verify|step back|re-?evaluate|reflect)|on second thought|but actually|i (?:might|may|could) be (?:wrong|missing|mistaken)|not (?:entirely |100% )?sure|let me think (?:about|again)|re-?think/gi
const sentences = t => t.split(/(?<=[.!?\n])\s+/).map(s => s.toLowerCase().replace(/[^a-z0-9 ]/g, '').trim()).filter(s => s.length >= 40)
const MUTATING_BASH = /\bsed -i\b|\btee\b|>\s*\S|\bgit (add|commit|checkout|apply)\b|python3? [-<]|cat\s*<<|\bmv\b|\bcp\b|\bnode --test\b|\bnpm (test|run)\b|\bnode [^\s]*\.m?js\b/

export function focus(events, window) {
  const rows = []   // per step
  let cur = null
  const seenReads = new Map(), recentSentences = []
  let rereads = 0, todoWrites = 0, firstAction = null, repeatSent = 0, totalSent = 0
  for (const e of events) {
    const d = e.data ?? {}
    if (e.type === 'step/start') cur = { step: d.step, reasoning: 0, hes: 0, calls: 0, mutating: 0 }
    if (e.type === 'assistant/message' && cur) {
      const r = reasoningOf(d.message)
      cur.reasoning = r.length; cur.hes = (r.match(HESITATION) ?? []).length
      const ss = sentences(r); totalSent += ss.length
      for (const s of ss) { if (recentSentences.includes(s)) repeatSent++; recentSentences.push(s) }
      if (recentSentences.length > 400) recentSentences.splice(0, recentSentences.length - 400)
      cur.out = d.usage?.outputTokens ?? 0
    }
    if (e.type === 'tool/call' && cur) {
      const a = args(e); cur.calls++
      if (d.name === 'todo_write') todoWrites++
      const mut = ['edit', 'write', 'multi_edit', 'apply_patch'].includes(d.name) || (d.name === 'bash' && MUTATING_BASH.test(String(a.command ?? '')))
      if (mut) { cur.mutating++; firstAction ??= cur.step }
      if (d.name === 'read') { const k = `${a.file_path}:${a.offset ?? 0}`; if (seenReads.has(k)) rereads++; seenReads.set(k, true) }
      if (['edit', 'write'].includes(d.name)) for (const k of [...seenReads.keys()]) if (k.startsWith(`${a.file_path}:`)) seenReads.delete(k)
    }
    if (e.type === 'step/end' && cur) { rows.push(cur); cur = null }
  }
  const n = rows.length || 1
  const reas = rows.map(r => r.reasoning), totalReas = reas.reduce((a, b) => a + b, 0), totalHes = rows.reduce((a, r) => a + r.hes, 0)
  const sorted = [...reas].sort((a, b) => a - b)
  const third = Math.max(1, Math.floor(n / 3))
  const avg = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0
  const early = avg(reas.slice(0, third)), late = avg(reas.slice(-third))
  const muts = rows.reduce((a, r) => a + r.mutating, 0), outTok = rows.reduce((a, r) => a + (r.out ?? 0), 0)
  return {
    reasoningCharsTotal: totalReas, reasoningCharsMean: totalReas / n, reasoningCharsP90: sorted[Math.floor(n * 0.9)] ?? 0, reasoningCharsMax: sorted.at(-1) ?? 0,
    bigThinkSteps: reas.filter(x => x > 6000).length,
    hesitationTotal: totalHes, hesitationPer1k: totalReas ? (totalHes / totalReas) * 1000 : 0, maxHesitationStep: Math.max(0, ...rows.map(r => r.hes)),
    reasoningRepeatRatio: totalSent ? repeatSent / totalSent : 0,
    reasoningLateVsEarly: early > 0 ? late / early : null,      // >1 = thinks MORE late in the run
    rereads, todoWrites, stepsToFirstAction: firstAction, mutatingSteps: rows.filter(r => r.mutating).length,
    thinkOnlyShare: rows.filter(r => r.calls === 0).length / n,
    outTokensPerMutation: muts ? outTok / muts : null,
  }
}

/** Facts the first message set; did each compaction summary keep them? needles: [{k, test(text)}] */
export function summaryChecks(events, needles) {
  const out = []
  let startT = null
  for (const e of events) {
    if (e.type === 'compaction/start') startT = e.time
    if (e.type === 'compaction/summary') {
      const t = (e.data.summary ?? []).map(c => c.text ?? '').join('\n')
      const hits = Object.fromEntries(needles.map(n => [n.k, n.test(t)]))
      out.push({ chars: t.length, shadowedTokens: e.data.shadowedTokenCount, summaryTokens: e.data.usage?.outputTokens, hits, score: needles.length ? needles.filter(n => hits[n.k]).length / needles.length : null, text: t.slice(0, 6000), startT })
    }
    if (e.type === 'compaction/end' && out.length && startT) { out.at(-1).secs = (e.time - startT) / 1000; startT = null }
  }
  return out
}
