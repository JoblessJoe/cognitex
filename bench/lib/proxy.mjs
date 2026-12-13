// Tiny pass-through proxy that pins the context window dsh sees.
// dsh adapters read the window from the server's /v1/models (n_ctx etc.), which beats the static
// config. The proxy rewrites those fields so one server can be benchmarked at 60k, 128k, 250k...
// The model itself is untouched: only dsh's budgeting (compaction triggers) changes.
import http from 'node:http'
import { mkdirSync, writeFileSync } from 'node:fs'
let dumpN = 0

const KEYS = new Set(['n_ctx', 'context_length', 'max_context_length', 'max_model_len', 'context', 'contextWindow', 'n_ctx_slot'])

export function rewriteWindow(node, window) {
  if (Array.isArray(node)) return node.forEach(n => rewriteWindow(n, window))
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (KEYS.has(k) && typeof v === 'number') node[k] = window
      else rewriteWindow(v, window)
    }
  }
}

export function startProxy(target, window) {
  const t = new URL(target)
  let log = []   // one row per model request: latency, size, and the server's own prompt/cache timings
  const server = http.createServer((req, res) => {
    const chat = req.method === 'POST' && /chat\/completions|\/completion/.test(req.url)
    const row = chat ? { t0: Date.now(), reqBytes: Number(req.headers['content-length'] ?? 0) } : null
    const meta = req.method === 'GET' && /^\/(v1\/models|props|slots|models)/.test(req.url)
    const up = http.request({ host: t.hostname, port: t.port, path: req.url, method: req.method, headers: { ...req.headers, host: t.host } }, r => {
      if (row) {
        let tail = ''
        r.once('data', () => { row.ttftMs = Date.now() - row.t0 })
        r.on('data', c => { tail = (tail + c.toString('latin1')).slice(-6000) })
        r.on('end', () => {
          row.totalMs = Date.now() - row.t0; row.status = r.statusCode
          const grab = k => { const m = tail.match(new RegExp('"' + k + '"\\s*:\\s*([0-9.]+)')); return m ? Number(m[1]) : undefined }
          for (const k of ['prompt_n', 'prompt_ms', 'cache_n', 'predicted_n', 'predicted_ms', 'prompt_tokens', 'completion_tokens']) row[k] = grab(k)
          log.push(row)
        })
      }
      if (!meta) { res.writeHead(r.statusCode, r.headers); return r.pipe(res) }
      const chunks = []
      r.on('data', c => chunks.push(c))
      r.on('end', () => {
        let body = Buffer.concat(chunks)
        try { const j = JSON.parse(body.toString()); rewriteWindow(j, window); body = Buffer.from(JSON.stringify(j)) } catch {}
        const h = { ...r.headers, 'content-length': body.length }
        delete h['content-encoding']
        res.writeHead(r.statusCode, h); res.end(body)
      })
    })
    up.on('error', e => { res.writeHead(502); res.end(String(e)) })
    if (chat && process.env.CX_BODYDUMP) {
      const cs = []; req.on('data', c => cs.push(c)); req.on('end', () => { mkdirSync(process.env.CX_BODYDUMP, { recursive: true }); writeFileSync(`${process.env.CX_BODYDUMP}/${String(dumpN++).padStart(4, '0')}.json`, Buffer.concat(cs)); up.end(Buffer.concat(cs)) })
    } else req.pipe(up)
  })
  return new Promise(ok => server.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${server.address().port}`, close: () => server.close(), takeLog: () => { const l = log; log = []; return l } })))
}
