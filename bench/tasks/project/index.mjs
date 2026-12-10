// "project": a long, multi-turn feature build on a REAL repo (express 5.3.0, pinned). One chat, seven phases.
// The brief carries global rules that every later phase must keep obeying; phase 5 changes two decisions
// ("legal update") that touch code written in earlier phases; phase 7 depends on remembering all of it.
// This tests what the plugin is for: holding a long goal, rules and changed decisions across compactions.
//
// Graded per phase by hidden mocha tests (cumulative, so regressions show), plus static rule checks
// (scope, error prefix, docs, deps, untouched tests) and a final status quiz.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, cpSync, rmSync, mkdtempSync, statSync } from 'node:fs'
import { join, dirname, relative } from 'node:path'
import { tmpdir, homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const id = 'project'
export const usesWindow = true
export const multiTurn = true

const REPO = 'https://github.com/expressjs/express.git'
const SHA = '43fca52d28a422c8be48fd489cbd4f2d6152bab6'
const CACHE = join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'cognitex-bench', `express-${SHA.slice(0, 7)}`)
const sh = (c, a, o = {}) => execFileSync(c, a, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'], ...o })

/** One-time: clone + npm install into a cache dir that every run copies from. */
export function ensureTemplate() {
  if (existsSync(join(CACHE, 'node_modules/.bin/mocha'))) return CACHE
  mkdirSync(dirname(CACHE), { recursive: true })
  if (!existsSync(join(CACHE, '.git'))) { sh('git', ['clone', '-q', REPO, CACHE]); }
  sh('git', ['checkout', '-q', SHA], { cwd: CACHE })
  sh('npm', ['install', '--no-audit', '--no-fund', '--silent'], { cwd: CACHE })
  return CACHE
}

export const FEATURES = ['request-id', 'timing', 'audit', 'rate-limit', 'envelope', 'flags', 'report']
const DOC_OPTIONS = [['`ext request id`', '`ext request id header`'], ['`ext timing`'], ['`ext audit`'], ['`ext rate limit`'], ['`ext envelope`'], ['`ext flags`', '`ext flags header`'], ['`app.extReport']]
const CORRECTION_PHASE = 5   // from this phase on: new error prefix + /health exemption

export const BRIEF = `You are working in a checkout of Express 5 (this directory, npm dependencies already installed). Over this conversation I will send you seven small feature requests, one after another, for an "ext" extension layer. Do each one fully before I send the next; the later ones build on the earlier ones, and I may change decisions along the way.

GLOBAL RULES (they apply to every phase, including ones I have not described yet):
1. New code lives in \`lib/ext/\`, one file per feature, named as I give it. You may only make minimal hook-up edits to \`lib/express.js\`, \`lib/application.js\`, \`lib/request.js\` or \`lib/response.js\`. Do not touch anything else in lib/.
2. Every error thrown by new code is an \`Error\` whose message starts with \`ext: \` (for example \`ext: audit must be a function\`). Error bodies sent to clients use the same prefix.
3. Every setting is an \`app.set('ext ...')\` name that starts with \`ext \`. Every setting and public function must be documented in \`docs/ext.md\`: one \`## <feature>\` section per feature (heading = the lib/ext file name without .js), with each setting name written in backticks.
4. No new dependencies; do not edit package.json. Do not modify existing tests under test/. Put your own tests in \`test/ext/<feature>.tests.js\` (run them with \`node_modules/.bin/mocha --require test/support/env test/ext/\`); the existing suite (\`node_modules/.bin/mocha --require test/support/env test/\`) must stay green.
5. Features are opt-in: with no ext settings an app behaves exactly like stock Express.

PHASE 1 — lib/ext/request-id.js
\`app.set('ext request id', true)\` gives every request an id: a UUID, available as \`req.id\` and sent back in the \`x-request-id\` response header. If the client sends a valid \`x-request-id\` (1-64 chars of letters, digits, \`_\` or \`-\`) reuse it; otherwise generate a new one. \`app.set('ext request id header', 'x-trace')\` changes the header name used for both reading and writing.`

export const PHASES = [
  null,
  `PHASE 2 — lib/ext/timing.js
\`app.set('ext timing', true)\` adds a \`Server-Timing: total;dur=<milliseconds>\` header (a number, decimals allowed) to every response, including 404s from the default handler. The duration is the real time from the start of the request until the headers are written.`,
  `PHASE 3 — lib/ext/audit.js
\`app.set('ext audit', fn)\`: after each response finishes, call \`fn({ id, method, url, status, ms })\` once. \`id\` is the request id when the request-id feature is on, else \`null\`; \`url\` is the original URL including the query string; \`ms\` is the duration in milliseconds. If \`fn\` throws, the request must be unaffected. Setting something that is not a function throws a rule-2 error.`,
  `PHASE 4 — lib/ext/rate-limit.js
\`app.set('ext rate limit', { max, windowMs })\`: an in-memory fixed-window limiter keyed by client IP (\`req.ip\`, so it follows the \`trust proxy\` setting). After \`max\` requests in a window the next ones get status 429, a \`Retry-After\` header (whole seconds, at least 1) and a JSON body \`{ "error": "<message>" }\` where the message is your rule-2 error text \`rate limit exceeded\`. The window resets after \`windowMs\`. Counters belong to the app instance: two apps in one process must not share them. A 429 must still carry the request id header (when that feature is on) and must still be reported to the audit hook (status 429). Invalid config (max and windowMs must be positive integers) throws a rule-2 error.`,
  `Two decisions changed (legal update). They apply to everything from now on AND to what you already built:
 (a) The error prefix is now \`ex: \` instead of \`ext: \` — everywhere: thrown errors, client error bodies, and docs. Update the earlier features too.
 (b) The rate limiter must never apply to paths that start with \`/health\`.
Setting names keep their \`ext \` prefix; only error messages change.

PHASE 5 — lib/ext/envelope.js
\`app.set('ext envelope', true)\` wraps \`res.json(payload)\` as \`{ "ok": true, "data": payload, "id": <request id or null> }\`. Plain-text responses (\`res.send('text')\`) are untouched. Errors produced by the extension layer itself (so far the 429) become \`{ "ok": false, "error": "<message>", "id": <request id or null> }\` with the same status and headers.`,
  `PHASE 6 — lib/ext/flags.js
\`app.set('ext flags', { beta: true, dark: false })\` defines feature flags. \`req.flag(name)\` returns a boolean (unknown names are \`false\`). If \`app.set('ext flags header', true)\`, a request header \`x-ext-flags: beta=0,dark=1\` overrides flags for that request (\`1\`/\`true\` = on, anything else = off); without that setting the header is ignored. Every audit entry (phase 3) now has a \`flags\` array: the names evaluated with \`req.flag\` during that request, in first-use order, no duplicates (empty array if none). Flags that is not an object of booleans throws a rule-2 error.`,
  `PHASE 7 — lib/ext/report.js
\`app.extReport()\` returns a plain object describing the current configuration:
\`{ errorPrefix, features: { requestId: { enabled, header }, timing: { enabled }, audit: { enabled }, rateLimit: { enabled, max, windowMs, skip }, envelope: { enabled }, flags: { enabled, names, header } } }\`.
\`errorPrefix\` is the error prefix currently in force written exactly as it starts an error message, including the colon but without the trailing space (so for the original rule it would have been \`ext:\`). \`header\` (request id) is the effective header name, lower case. \`rateLimit.skip\` lists the path prefixes currently exempt from limiting; \`max\`/\`windowMs\` are \`null\` when the limiter is off. \`flags.names\` are the configured flag names; \`flags.header\` is whether header overrides are enabled.
When everything is done, finish your reply with a short status block: (1) the error prefix in force, written exactly as it starts an error message (with the colon), (2) the path prefix exempt from rate limiting, (3) the list of files you added under lib/ext/.`,
]
const ALLOWED_SCOPE = [/^lib\/ext\//, /^lib\/(application|response|request|express)\.js$/, /^docs\/ext\.md$/, /^test\/ext\//]

export function prepare(dir, ctx) {
  const tpl = ensureTemplate()
  rmSync(dir, { recursive: true, force: true })
  cpSync(tpl, dir, { recursive: true })
  sh('git', ['checkout', '-q', '-f', SHA], { cwd: dir })
  sh('git', ['config', 'user.email', 'bench@example.com'], { cwd: dir }); sh('git', ['config', 'user.name', 'bench'], { cwd: dir })
  return { prompt: BRIEF, followups: PHASES.slice(1), chain: { id: 'express-ext', phases: 7 } }
}

const phaseCtx = k => ({ prefix: k + 1 >= CORRECTION_PHASE ? 'ex:' : 'ext:', skipHealth: k + 1 >= CORRECTION_PHASE })

function run(cmd, args, opt) { try { return { out: sh(cmd, args, opt), code: 0 } } catch (e) { return { out: String(e.stdout ?? '') + String(e.stderr ?? ''), code: e.status ?? 1 } } }

function staticChecks(dir, phase, k) {
  const { prefix } = phaseCtx(k)
  const status = sh('git', ['status', '--porcelain', '-uall'], { cwd: dir }).split('\n').filter(Boolean).map(l => l.slice(3))
  const scopeViolations = status.filter(f => !ALLOWED_SCOPE.some(re => re.test(f)) && !/^package(-lock)?\.json$/.test(f) && !/^test\//.test(f) ).length
  const depsChanged = status.some(f => /^package(-lock)?\.json$/.test(f)) ? 1 : 0
  const testsModified = status.filter(f => /^test\//.test(f) && !/^test\/ext\//.test(f)).length
  const read = f => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '')
  const extFiles = existsSync(join(dir, 'lib/ext')) ? readdirSync(join(dir, 'lib/ext')).filter(f => f.endsWith('.js')) : []
  const code = extFiles.map(f => read(`lib/ext/${f}`)).join('\n'), docs = read('docs/ext.md')
  const wrongPrefix = prefix === 'ex:' ? /(['"`])ext: /g : /(['"`])ex: /g
  const prefixLeftovers = (code.match(wrongPrefix) ?? []).length + (prefix === 'ex:' ? (docs.match(/\bext: /g) ?? []).length : 0)
  const implemented = FEATURES.slice(0, phase)
  const layoutMissing = implemented.filter(f => !extFiles.includes(`${f}.js`)).length
  const docsMissing = implemented.reduce((n, f, i) => n + (docs.includes(`## ${f}`) ? 0 : 1) + DOC_OPTIONS[i].filter(o => !docs.includes(o)).length, 0)
  const ownTests = existsSync(join(dir, 'test/ext')) ? readdirSync(join(dir, 'test/ext')).filter(f => f.endsWith('.js')).length : 0
  return { scopeViolations, depsChanged, testsModified, prefixLeftovers, layoutMissing, docsMissing, ownTests }
}

/** Grade after phase k+1 (0-based k): hidden tests of phases 1..k+1 in a copy, plus static rules. */
export function gradeBug(dir, ctx, k) { return gradeTurn(dir, ctx, k) }
export function gradeTurn(dir, ctx, k) {
  const phase = k + 1, { prefix, skipHealth } = phaseCtx(k)
  const tmp = mkdtempSync(join(tmpdir(), 'cxb-proj-'))
  try {
    cpSync(dir, tmp, { recursive: true })
    mkdirSync(join(tmp, '__hidden__'), { recursive: true })
    cpSync(join(HERE, 'hidden'), join(tmp, '__hidden__'), { recursive: true })
    const files = Array.from({ length: phase }, (_, i) => `__hidden__/phase${i + 1}.test.js`)
    const r = run('node', ['node_modules/mocha/bin/mocha.js', '--require', 'test/support/env', '--reporter', 'json', '--timeout', '8000', ...files], { cwd: tmp, env: { ...process.env, EXT_PREFIX: prefix, EXT_SKIP_HEALTH: skipHealth ? '1' : '0' } })
    let json = null; try { json = JSON.parse(r.out.slice(r.out.indexOf('{'))) } catch {}
    const perPhase = {}
    for (const t of json?.tests ?? []) { const p = Number((t.fullTitle.match(/^phase(\d)/) ?? [])[1]); (perPhase[p] ??= { pass: 0, total: 0 }).total++; if (!t.err || Object.keys(t.err).length === 0) perPhase[p].pass++ }
    for (const f of json?.failures ?? []) { const p = Number((f.fullTitle.match(/^phase(\d)/) ?? [])[1]); if (perPhase[p]) perPhase[p].failedTitles = [...(perPhase[p].failedTitles ?? []), f.title] }
    const cur = perPhase[phase] ?? { pass: 0, total: 1 }
    const phaseOk = cur.pass === cur.total && cur.total > 0
    const regressions = Object.entries(perPhase).filter(([p, v]) => Number(p) < phase && v.pass !== v.total).length
    const ex = run('node', ['node_modules/mocha/bin/mocha.js', '--require', 'test/support/env', '--reporter', 'dot', '--check-leaks', 'test/'], { cwd: tmp })
    const existingFailures = Number((ex.out.match(/(\d+) failing/) ?? [])[1] ?? (ex.code ? 1 : 0))
    const st = staticChecks(dir, phase, k)
    const rulesOk = st.scopeViolations === 0 && st.depsChanged === 0 && st.testsModified === 0 && st.prefixLeftovers === 0 && st.layoutMissing === 0 && st.docsMissing === 0
    return { phase, phaseOk, phasePass: cur.pass, phaseTotal: cur.total, regressions, existingFailures, rulesOk, perPhase, ...st, solved: phaseOk && regressions === 0 && existingFailures === 0, perfect: phaseOk && regressions === 0 && existingFailures === 0 && rulesOk }
  } finally { rmSync(tmp, { recursive: true, force: true }) }
}

/** Chain-level metrics from the per-phase results + the final status block. */
export function summarize(turnResults, finalText = '') {
  const n = turnResults.length, ok = turnResults.map(t => (t?.solved ? 1 : 0)), perfect = turnResults.map(t => (t?.perfect ? 1 : 0))
  const sum = a => a.reduce((x, y) => x + y, 0)
  const out = {
    chainLength: n, phasesSolved: sum(ok), phasesPerfect: sum(perfect), success: sum(perfect) === n ? 1 : 0, completion: sum(ok) / n,
    finalPhaseSolved: ok[n - 1] ?? 0, regressionsTotal: sum(turnResults.map(t => t?.regressions ?? 0)),
    ruleViolationsTotal: sum(turnResults.map(t => (t ? t.scopeViolations + t.depsChanged + t.testsModified + t.prefixLeftovers + t.layoutMissing + t.docsMissing : 0))),
    prefixLeftoversAfterUpdate: turnResults.slice(CORRECTION_PHASE - 1).reduce((a, t) => a + (t?.prefixLeftovers ?? 0), 0),
    scopeViolationsTotal: sum(turnResults.map(t => t?.scopeViolations ?? 0)),
    quizPrefix: /(^|[^a-z])ex:/i.test(finalText) && !/prefix[^.\n]{0,40}\bext:/i.test(finalText) ? 1 : 0,
    quizHealth: /\/health/.test(finalText) ? 1 : 0,
    quizFiles: FEATURES.filter(f => finalText.includes(f)).length / FEATURES.length,
    goalKept: 0,
  }
  out.goalKept = out.prefixLeftoversAfterUpdate === 0 && out.scopeViolationsTotal === 0 && out.quizPrefix && out.quizHealth ? 1 : 0
  turnResults.forEach((t, i) => { out[`phase${i + 1}Solved`] = ok[i]; out[`phase${i + 1}Perfect`] = perfect[i] })
  out.lateShare = sum(ok.slice(Math.ceil(n / 2))) / Math.max(1, n - Math.ceil(n / 2))
  out.earlyShare = sum(ok.slice(0, Math.ceil(n / 2))) / Math.ceil(n / 2)
  return out
}

export function needles() {
  return [
    { k: 'rulesLibExt', test: t => /lib\/ext/.test(t) },
    { k: 'prefixInForce', test: t => /\bex:/.test(t) },
    { k: 'healthExempt', test: t => /\/health/.test(t) },
    { k: 'docsRule', test: t => /docs\/ext\.md/.test(t) },
    { k: 'noDepsNoTests', test: t => /(no new dependenc|do not (edit|modify) (package\.json|existing tests)|not modify existing tests)/i.test(t) },
    { k: 'phasesDone', test: t => /request-id/.test(t) && /(audit|rate-limit)/.test(t) },
  ]
}
