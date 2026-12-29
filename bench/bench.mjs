#!/usr/bin/env node
// cognitex benchmark runner. Stdlib only.
//   node bench/bench.mjs run --target http://127.0.0.1:8080 --server-model my-model \
//        --windows 65536,131072,262144 --seeds 5 --tasks haul,trap,repeat --arms baseline,on
//   node bench/bench.mjs report bench/results/<run-dir>
//   node bench/bench.mjs run --smoke      # 1 tiny run per arm to check your setup
import { spawn, execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync, readFileSync, existsSync, appendFileSync, rmSync, copyFileSync, symlinkSync } from 'node:fs'
import { join, resolve, dirname, basename } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { startProxy } from './lib/proxy.mjs'
import { findSession, readEvents, analyze, deep, finalText, focus, summaryChecks } from './lib/transcript.mjs'
import { report } from './lib/report.mjs'
import { startSysmon } from './lib/sysmon.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')

function parse(argv) {
  const o = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) { const k = a.slice(2); const n = argv[i + 1]; if (n === undefined || n.startsWith('--')) o[k] = true; else { o[k] = n; i++ } } else o._.push(a)
  }
  return o
}

// Arms. cognitex config keys are documented in the README; `false` switches a feature off.
export const ARMS = {
  // The only baseline: stock dsh with the compaction headroom fixed the way a careful user would set it
  // (dsh's own default, 65,536, is larger than a small window, so compaction never fires - an unfair strawman).
  baseline: { profile: 'cxb-off', extraYaml: '- id: compaction-basic\n  config: { headroomTokens: 4096, thresholdRatio: 0.8, maxTokens: 4096 }\n' },
  on: { profile: 'cxb-on', cognitex: {} },
  // same as `on` but compacts at 80% (65% thrashes on small windows)
  'on-80': { profile: 'cxb-on', cognitex: { safePointRatio: 0.8 } },
  // 80% ratio AND an 8k summary reserve: the default 16k reserve made compaction fire at ~50% of a 64k window
  'on-8k': { profile: 'cxb-on', cognitex: { safePointRatio: 0.8, summaryMaxTokens: 8192 } },
  // stage 1 (docs: Notes/bench-tuning-plan): only the compaction reserve differs
  'on-sum16k': { profile: 'cxb-on', cognitex: { summaryMaxTokens: 16384 } },
  'on-sum4k': { profile: 'cxb-on', cognitex: { summaryMaxTokens: 4096 } },
  'on-no-anchor': { profile: 'cxb-on', cognitex: { anchor: false } },
  'on-no-mask': { profile: 'cxb-on', cognitex: { mask: false } },
  'on-no-loopguard': { profile: 'cxb-on', cognitex: { loopGuard: false } },
  'on-only-anchor': { profile: 'cxb-on', cognitex: { mask: false, loopGuard: false, safePointRatio: false } },
}

function ensureProfile(dshHome, name, cognitexSpec) {
  const dir = join(dshHome, 'profiles', name)
  if (existsSync(join(dir, 'node_modules'))) return
  mkdirSync(dir, { recursive: true })
  const withCx = name === 'cxb-on'
  const deps = { 'dsh-llm-openai-compat': process.env.DSH_LLAMACPP ?? `link:${process.env.DSH_LLM_PLUGIN ?? ""}`, ...(withCx ? { cognitex: cognitexSpec } : {}) }
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', 'dsh-llm-openai-compat', ...(withCx ? ['cognitex'] : [])]
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: name, private: true, dependencies: deps, dsh: { profile: { bundles } } }, null, 2))
  writeFileSync(join(dir, 'cordis.yml'), '[]\n'); writeFileSync(join(dir, 'cordis.patch.yml'), '[]\n')
  execFileSync('pnpm', ['install'], { cwd: dir, stdio: 'inherit' })
}

function patchFor(template, vars, cognitexCfg, extraYaml = '') {
  let y = readFileSync(template, 'utf8')
  for (const [k, v] of Object.entries(vars)) y = y.replaceAll(`{{${k}}}`, String(v))
  y += '\n' + extraYaml
  if (cognitexCfg) y += `\n- id: tool-compact-now\n  config: ${JSON.stringify(cognitexCfg)}\n`
  return y
}

function runDsh({ o, profile, patch, workdir, prompt, timeoutS, logFile, onSpawn, extraArgs = [] }) {
  const args = [profile, '--patch', patch, ...extraArgs, prompt]
  let cmd, cargs, cwd, env = { ...process.env, ...(o['dsh-home'] ? { DSH_HOME: o['dsh-home'] } : {}), ...(o['compact-agent-instructions'] ? { DSH_AGENTS_HOME: o['dsh-home'] } : {}) }
  if (o['dsh-dir']) {
    // checkout without a global binary: run from the checkout, then chdir into the workdir
    writeFileSync(join(tmpdir(), 'cxb-chdir.mjs'), 'if (process.env.BENCH_CWD) process.chdir(process.env.BENCH_CWD)\n')
    cmd = 'node'; cargs = ['--import', 'tsx/esm', '--import', join(tmpdir(), 'cxb-chdir.mjs'), 'apps/cli/src/bin.ts', ...args]
    cwd = o['dsh-dir']; env.BENCH_CWD = workdir
  } else { cmd = 'dsh'; cargs = args; cwd = workdir }
  return new Promise(res => {
    const t0 = Date.now()
    const p = spawn(cmd, cargs, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    onSpawn?.(p.pid)
    const log = []
    p.stdout.on('data', d => log.push(d)); p.stderr.on('data', d => log.push(d))
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-p.pid, 'SIGKILL') } catch {} }, timeoutS * 1000)
    p.on('close', code => { clearTimeout(timer); writeFileSync(logFile, Buffer.concat(log)); res({ code, timedOut, wallS: (Date.now() - t0) / 1000 }) })
  })
}

async function run(o) {
  // --compact-agent-instructions: run with a private DSH_HOME whose AGENTS.md is short (dsh always reads <home>/AGENTS.md and
  // <agents-home>/AGENTS.md, and the home comes from env only). Profiles are shared via symlink; sessions stay out of the dsh UI.
  if (o['compact-agent-instructions']) {
    o['dsh-home'] = join(HERE, 'compact-agent-instructions')
    if (!existsSync(join(o['dsh-home'], 'profiles'))) symlinkSync(join(homedir(), '.dsh', 'profiles'), join(o['dsh-home'], 'profiles'))
  }
  const dshHome = o['dsh-home'] ?? join(homedir(), '.dsh')
  const smoke = !!o.smoke
  if (!o.target || !o['server-model']) throw new Error('--target and --server-model are required')
  const target = o.target
  const windows = String(o.windows ?? (smoke ? '65536' : '65536,131072,262144')).split(',').map(Number)
  const seeds = Array.from({ length: Number(o.seeds ?? (smoke ? 1 : 5)) }, (_, i) => i + 1)
  const tasks = String(o.tasks ?? (smoke ? 'repeat' : 'haul,trap,repeat')).split(',')
  const arms = String(o.arms ?? 'baseline,on').split(',')
  const timeoutS = Number(o.timeout ?? 3600)
  const template = resolve(o['provider-template'] ?? join(HERE, 'providers/openai-compatible.yml'))
  const outDir = resolve(o.out ?? join(HERE, 'results', o.name ?? new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)))
  mkdirSync(join(outDir, 'transcripts'), { recursive: true })
  const runsFile = join(outDir, 'runs.jsonl')
  const done = new Set(existsSync(runsFile) ? readFileSync(runsFile, 'utf8').split('\n').filter(Boolean).map(l => { const r = JSON.parse(l); return `${r.task}|${r.window}|${r.arm}|${r.seed}` }) : [])

  // forge: --arm-file <json> adds one arm (name = file basename), shape {profile, cognitex?, extraYaml?}; profile must be cxb-on or cxb-off
  if (o['arm-file']) ARMS[basename(o['arm-file'], '.json')] = JSON.parse(readFileSync(resolve(o['arm-file']), 'utf8'))
  for (const a of arms) if (!ARMS[a]) throw new Error(`unknown arm ${a}; known: ${Object.keys(ARMS)}`)
  ensureProfile(dshHome, 'cxb-off'); ensureProfile(dshHome, 'cxb-on', o.cognitex ?? `link:${ROOT}`)
  const mods = {}; for (const t of tasks) mods[t] = await import(`./tasks/${t}/index.mjs`)

  // run list, interleaved so slow drift (thermal, cache, load) hits both arms alike
  const list = []
  for (const seed of seeds) for (const t of tasks) for (const w of (mods[t].usesWindow ? windows : [windows[0]])) {
    const order = (seed + w / 1024) % 2 ? [...arms] : [...arms].reverse()
    for (const arm of order) list.push({ task: t, window: w, arm, seed })
  }
  console.log(`${list.length} runs -> ${outDir}`)
  writeFileSync(join(outDir, 'config.json'), JSON.stringify({ target, windows, seeds, tasks, arms, timeoutS, serverModel: o['server-model'], effort: o.effort ?? 'low', when: new Date().toISOString(), smoke }, null, 2))

  const sh = (c, a, opt = {}) => { try { return execFileSync(c, a, { encoding: 'utf8', ...opt }).trim() } catch { return null } }
  const modelsInfo = await fetch(`${target}/v1/models`).then(r => r.json()).catch(() => null)
  writeFileSync(join(outDir, 'env.json'), JSON.stringify({
    node: process.version, os: sh('uname', ['-sr']), gpus: sh('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader']),
    cognitexVersion: JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version, cognitexSha: sh('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT }), cognitexDirty: !!sh('git', ['status', '--porcelain'], { cwd: ROOT }),
    dshSha: o['dsh-dir'] ? sh('git', ['rev-parse', '--short', 'HEAD'], { cwd: o['dsh-dir'] }) : sh('dsh', ['--version']),
    serverModels: modelsInfo, arms: Object.fromEntries(arms.map(a => [a, ARMS[a]])), providerTemplate: readFileSync(template, 'utf8'), argv: process.argv.slice(2),
  }, null, 2))
  mkdirSync(join(outDir, 'diffs'), { recursive: true })

  const proxies = new Map()
  for (const [i, job] of list.entries()) {
    const key = `${job.task}|${job.window}|${job.arm}|${job.seed}`
    if (done.has(key)) continue
    if (!proxies.has(job.window)) proxies.set(job.window, await startProxy(target, job.window))
    const proxy = proxies.get(job.window), arm = ARMS[job.arm], mod = mods[job.task]
    const id = `cxbrun${Math.random().toString(36).slice(2, 8)}`
    const workdir = join(tmpdir(), id); mkdirSync(workdir, { recursive: true })
    const ctx = { seed: job.seed, window: job.window, ...(o.modules ? { modules: Number(o.modules) } : {}) }
    const prepared = mod.prepare(workdir, ctx), { prompt } = prepared
    execFileSync('git', ['init', '-q'], { cwd: workdir })
    execFileSync('git', ['-c', 'user.name=bench', '-c', 'user.email=b@b', 'add', '-A'], { cwd: workdir })
    execFileSync('git', ['-c', 'user.name=bench', '-c', 'user.email=b@b', 'commit', '-q', '--allow-empty', '-m', 'fixture'], { cwd: workdir })
    const patch = join(workdir, '..', `${id}.patch.yml`)
    writeFileSync(patch, patchFor(template, { BASE_URL: proxy.url, SERVER_MODEL: o['server-model'], WINDOW: job.window, EFFORT: o.effort ?? 'low' }, arm.cognitex, (arm.extraYaml ?? '')))
    process.stdout.write(`[${i + 1}/${list.length}] ${key} ... `)
    proxy.takeLog()   // drop anything from a previous run
    const mon = startSysmon({ port: (u => u.port || (u.protocol === 'https:' ? '443' : '80'))(new URL(target)) })
    const spawnTurn = (text, extraArgs = [], suffix = '') => runDsh({ o: { ...o, 'dsh-home': o['dsh-home'] }, profile: arm.profile, patch, workdir, prompt: text, extraArgs, timeoutS, logFile: join(outDir, 'transcripts', `${job.task}-${job.window}-${job.arm}-${job.seed}${suffix}.dsh.log`), onSpawn: pid => mon.setRoot(pid) })
    const r = await spawnTurn(prompt)
    // multi-turn tasks (project, chainswe): resume the SAME chat for each follow-up message, grade after every turn
    const turnResults = [], turnWall = [r.wallS]
    if (mod.multiTurn) {
      const gradeIt = async k => { try { return await (mod.gradeTurn ?? mod.gradeBug)(workdir, ctx, k) } catch (e) { return { error: String(e), solved: false, perfect: false } } }
      const first = findSession(dshHome, workdir)
      if (first) {
        const sid = basename(dirname(first))
        turnResults.push(await gradeIt(0))
        for (const [i, text] of (prepared.followups ?? []).entries()) {
          if (r.timedOut) break
          const rr = await spawnTurn(text, ['--session-id', sid], `-t${i + 2}`)
          turnWall.push(rr.wallS); r.wallS += rr.wallS; r.timedOut = r.timedOut || rr.timedOut
          turnResults.push(await gradeIt(i + 1))
        }
        while (turnResults.length < 1 + (prepared.followups ?? []).length) turnResults.push({ solved: false, perfect: false, missing: true })   // never reached
      }
    }
    const sys = await mon.stop()
    mkdirSync(join(outDir, 'sys'), { recursive: true })
    writeFileSync(join(outDir, 'sys', `${job.task}-${job.window}-${job.arm}-${job.seed}.json`), JSON.stringify(sys.samples))
    const sess = findSession(dshHome, workdir)
    const rec = { task: job.task, window: job.window, arm: job.arm, seed: job.seed, ...r, invalid: !sess, prompt, modelRequests: proxy.takeLog(), sys: sys.summary, cognitexCfg: arm.cognitex ?? null, at: new Date().toISOString() }
    if (sess) {
      const events = readEvents(sess)
      Object.assign(rec, analyze(events))
      Object.assign(rec, deep(events))
      Object.assign(rec, focus(events, job.window))
      if (mod.needles) { rec.summaries = summaryChecks(events, mod.needles(ctx)); const sc = rec.summaries.map(x => x.score); rec.summaryNeedleScore = sc.length ? sc.reduce((a, b) => a + b, 0) / sc.length : null; rec.summaryTokensMean = rec.summaries.length ? rec.summaries.reduce((a, x) => a + (x.summaryTokens ?? 0), 0) / rec.summaries.length : null; rec.compactionSecs = rec.summaries.reduce((a, x) => a + (x.secs ?? 0), 0) }
      if (mod.drift) Object.assign(rec, mod.drift(events))
      rec.finalText = finalText(events).slice(0, 4000)
      if (mod.multiTurn) { Object.assign(rec, mod.summarize(turnResults, rec.finalText)); rec.turnResults = turnResults; rec.turnWall = turnWall }
      else try { Object.assign(rec, await mod.grade(workdir, ctx, events)) } catch (e) { rec.gradeError = String(e) }
      // when did each module get its edit, how big was the context then, had we compacted yet?
      for (const m of rec.perModule ?? []) { const ed = rec.edits.find(x => x.file.endsWith(`mod_${String(m.i).padStart(2, '0')}.js`)); if (ed) Object.assign(m, { editStep: ed.step, promptAtEdit: ed.prompt, compactionsBeforeEdit: ed.compactionsBefore }) }
      try { execFileSync('git', ['add', '-A'], { cwd: workdir }); writeFileSync(join(outDir, 'diffs', `${job.task}-${job.window}-${job.arm}-${job.seed}.patch`), execFileSync('git', ['diff', '--cached', '--stat', '-p', 'HEAD'], { cwd: workdir, maxBuffer: 1 << 26 }).subarray(0, 400_000)) } catch {}
      copyFileSync(sess, join(outDir, 'transcripts', `${job.task}-${job.window}-${job.arm}-${job.seed}.zst`))
      // transcript is saved; drop the dsh session folder so bench runs don't clutter the dsh UI
      const sd = dirname(dirname(sess)); if (basename(sd).includes(basename(workdir))) rmSync(sd, { recursive: true, force: true })
    }
    appendFileSync(runsFile, JSON.stringify(rec) + '\n')
    console.log(rec.invalid ? 'INVALID (no session)' : `success=${rec.success}${rec.sys?.contaminated ? ' ⚠ ' + rec.sys.reasons.join('; ') : ''} steps=${rec.steps} peak=${rec.promptPeak} ${Math.round(r.wallS)}s${r.timedOut ? ' TIMEOUT' : ''}`)
    if (!o.keep) rmSync(workdir, { recursive: true, force: true })
    rmSync(patch, { force: true })
  }
  for (const p of proxies.values()) p.close()
  writeFileSync(join(outDir, 'report.md'), report(runsFile, outDir)); writeFileSync(join(outDir, 'report-clean.md'), report(runsFile, outDir, { clean: true }))
  console.log(`report: ${join(outDir, 'report.md')}`)
}

const o = parse(process.argv.slice(2))
if (o._[0] === 'run') await run(o)
else if (o._[0] === 'reflag') {   // recompute the contamination flags from saved samples (after changing thresholds)
  const { summarize } = await import('./lib/sysmon.mjs'), d = resolve(o._[1]), f = join(d, 'runs.jsonl')
  const rows = readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  for (const r of rows) { const sf = join(d, 'sys', `${r.task}-${r.window}-${r.arm}-${r.seed}.json`); if (existsSync(sf)) r.sys = summarize(JSON.parse(readFileSync(sf, 'utf8'))) }
  writeFileSync(f, rows.map(r => JSON.stringify(r)).join('\n') + '\n'); console.log(`reflagged ${rows.length} runs; contaminated now: ${rows.filter(r => r.sys?.contaminated).length}`)
}
else if (o._[0] === 'report') { const d = resolve(o._[1]); writeFileSync(join(d, 'report.md'), report(join(d, 'runs.jsonl'), d)); writeFileSync(join(d, 'report-clean.md'), report(join(d, 'runs.jsonl'), d, { clean: true })); console.log(join(d, 'report.md'), join(d, 'report-clean.md')) }
else console.log('usage: node bench/bench.mjs run [--smoke] [--target URL] [--server-model ID] [--windows a,b] [--seeds N] [--tasks haul,trap,repeat] [--arms baseline,on] [--dsh-dir PATH] [--timeout S]\n       node bench/bench.mjs report <results-dir>')
