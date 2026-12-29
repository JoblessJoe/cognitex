// Targeted A2 measurement: how much prefix-cache does keeping tools on a
// compaction request save? No bench harness, no GPU juggling — direct calls
// against a live OpenAI-compatible server with a synthetic compaction-shaped request.
//
// Method:
//   1. Warm the cache with a ~40k-token prompt carrying a realistic tool block.
//   2. Variant A (new adapter behavior): repeat the identical prefix + tools and
//      append the compaction instruction -> prompt should be a cache HIT.
//   3. Variant B (old adapter behavior): same prefix but WITHOUT the tools block
//      -> tools render at prompt START on Qwen, so the whole prefix misses.
//   4. Read prompt_tokens_details.cached_tokens from the usage of each call.
//
//   node measure-a2.mjs --url http://HOST:PORT --model ID
//                        [--repeat N] [--tokens 40000]
import { readFileSync } from 'node:fs'

const args = process.argv.slice(2)
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt }
const URL_BASE = opt('url')
const MODEL = opt('model')
if (!URL_BASE || !MODEL) { console.error('--url and --model are required'); process.exit(1) }
const REPEAT = Number(opt('repeat', 3))
const TARGET_TOKENS = Number(opt('tokens', 40_000))

// Realistic tool block: ~20 function defs modeled on the live profile's shapes.
const TOOLS = JSON.parse(readFileSync(new URL('./a2-tools.json', import.meta.url), 'utf8'))

const FILLER = `The quick brown fox jumps over the lazy dog while the server logs rotate at midnight. ` +
  `Pipeline stage four validates the checksum, then hands the payload to the compaction worker. ` +
  `Memory pressure climbs steadily as the session accumulates tool results and reasoning fragments. ` +
  `Each request re-sends the full prompt prefix; the serving engine reuses cached tokens when the ` +
  `byte-identical prefix reappears. Summarization calls are auxiliary one-shot requests that must ` +
  `not disturb the main conversation's cached prefix. The model produces a structured checkpoint ` +
  `with eight fixed sections so another model can resume without loss of essential context. `

function fillerMessages(targetTokens) {
  // ~4 chars/token heuristic; build user/assistant pairs until we pass target.
  const messages = []
  let chars = 0
  const targetChars = targetTokens * 4
  let i = 0
  while (chars < targetChars) {
    const chunk = FILLER.repeat(6)
    messages.push({ role: 'user', content: `Segment ${i}: ${chunk}` })
    messages.push({ role: 'assistant', content: `Acknowledged segment ${i}. ${chunk.slice(0, 400)}` })
    chars += (chunk.length + 400) * 2
    i += 1
    if (i > 400) break
  }
  return messages
}

const INSTRUCTION = `You are now acting as a compaction engine for this AI coding assistant. Output TEXT ONLY: ` +
  `never call a tool, never continue the task. Condense the conversation ABOVE into a structured checkpoint. ` +
  `## Primary Request and Intent\n- [goals]\n## Key Technical Concepts\n- [concepts]\n## Files and Code\n- [paths]\n` +
  `## Errors and Fixes\n- [errors]\n## Pending Jobs\n- [jobs]\n## Current Work\n- [work]\n## Next Step\n- [next]\n` +
  `## Critical Context\n- [context]\nRules:\n- Preserve exact file paths, commands, error strings, identifiers.\n`

async function call(messages, tools, label) {
  const body = {
    model: MODEL, messages, stream: true, stream_options: { include_usage: true },
    max_tokens: 512, temperature: 0,
    ...(tools ? { tools } : {}),
  }
  const t0 = performance.now()
  const res = await fetch(`${URL_BASE}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`${label}: HTTP ${res.status} ${await res.text().catch(() => '')}`)
  let usage, finish
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const bytes of res.body) {
    buffer += decoder.decode(bytes, { stream: true })
    let nl
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (payload === '[DONE]') continue
      try {
        const ev = JSON.parse(payload)
        if (ev.usage) usage = ev.usage
        if (ev.choices?.[0]?.finish_reason) finish = ev.choices[0].finish_reason
      } catch { /* partial */ }
    }
  }
  const ms = Math.round(performance.now() - t0)
  const prompt = usage?.prompt_tokens ?? 0
  const cached = usage?.prompt_tokens_details?.cached_tokens ?? 0
  const completion = usage?.completion_tokens ?? 0
  console.log(`${label}: prompt=${prompt} cached=${cached} uncached=${prompt - cached} completion=${completion} finish=${finish} ${ms}ms`)
  return { prompt, cached, uncached: prompt - cached, completion, ms, finish }
}

const messages = fillerMessages(TARGET_TOKENS)
console.log(`warmup: ${messages.length} messages, target ~${TARGET_TOKENS} tokens, ${TOOLS.length} tools`)

// 1. Warm the cache WITH tools (the normal conversation shape).
const warm = await call(messages, TOOLS, 'warmup (with tools)')
if (warm.completion === 0) throw new Error('warmup produced no output — server busy?')

// 2. Variants, alternating to cancel drift. Each variant = warm prefix + instruction.
const withTools = [], without = []
for (let i = 0; i < REPEAT; i += 1) {
  withTools.push(await call([...messages, { role: 'user', content: INSTRUCTION }], TOOLS, `A${i + 1} keep-tools   `))
  without.push(await call([...messages, { role: 'user', content: INSTRUCTION }], null, `B${i + 1} strip-tools `))
}

const avg = (xs, k) => Math.round(xs.reduce((a, x) => a + x[k], 0) / xs.length)
const row = (name, xs) => ({
  arm: name, prompt: avg(xs, 'prompt'), cached: avg(xs, 'cached'), uncached: avg(xs, 'uncached'),
  completion: avg(xs, 'completion'), ms: avg(xs, 'ms'),
})
const results = { at: new Date().toISOString(), url: URL_BASE, model: MODEL, repeat: REPEAT, targetTokens: TARGET_TOKENS,
  warmup: { prompt: warm.prompt, cached: warm.cached }, rows: [row('A keep-tools', withTools), row('B strip-tools', without)] }
console.log('\n=== summary (avg of ' + REPEAT + ') ===')
for (const r of results.rows) console.log(`${r.arm}: prompt=${r.prompt} cached=${r.cached} uncached=${r.uncached} ${r.ms}ms`)
const a = results.rows[0], b = results.rows[1]
console.log(`cache-saved by keeping tools: ${b.uncached - a.uncached} uncached tokens/call (${Math.round(100 * (b.uncached - a.uncached) / Math.max(1, b.uncached))}% of the stripped arm)`)
console.log(`latency delta: ${a.ms - b.ms} ms (positive = keep-tools faster)`)

const { writeFileSync, mkdirSync } = await import('node:fs')
const out = new URL('./results/a2-measure', import.meta.url).pathname
mkdirSync(out, { recursive: true })
writeFileSync(`${out}/result.json`, JSON.stringify(results, null, 2))
console.log(`wrote ${out}/result.json`)