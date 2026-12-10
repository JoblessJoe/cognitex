// ChainSWE (arXiv 2607.02606, data: HF C-lister/ChainSWE, MIT): a chain of real bug reports from one repo,
// fixed one after another in ONE chat. Success per bug falls with chain depth in the paper (up to -70%), so this
// is a direct test of context rot / goal drift on real code. Needs docker + `python3 export.py` -> chains.json.
//
// Layout: the repo is copied out of the chain's docker image into the workdir so dsh edits it on the host; a helper
// `./t <command>` runs commands inside the image with the workdir bind-mounted (the image has the right Python env).
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, mkdtempSync, cpSync, appendFileSync, chmodSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { userInfo } from 'node:os'
const UID = `${userInfo().uid}:${userInfo().gid}`
// Tests run as root (conda etc. need it); a trailing chown hands the files back to the host user.
const RUN_FLAGS = ['-e', 'PYTHONDONTWRITEBYTECODE=1']
const CHOWN = `__rc=$?; chown -R ${UID} . 2>/dev/null; exit $__rc`

const HERE = dirname(fileURLToPath(import.meta.url))
export const id = 'chainswe'
export const usesWindow = true
export const multiTurn = true

let CHAINS
export function chains() {
  if (!CHAINS) {
    const f = join(HERE, 'chains.json')
    if (!existsSync(f)) throw new Error('chainswe: run `python3 bench/tasks/chainswe/export.py <parquet dir> > bench/tasks/chainswe/chains.json` first')
    CHAINS = JSON.parse(readFileSync(f, 'utf8'))
  }
  return CHAINS
}

/** The validated chain list (see validate.mjs); falls back to all chains. seed picks one, deterministically. */
export function pick(seed) {
  if (process.env.CXB_FORCE_CHAIN) return chains().find(c => c.id === process.env.CXB_FORCE_CHAIN)
  const ok = existsSync(join(HERE, 'validated.json')) ? JSON.parse(readFileSync(join(HERE, 'validated.json'), 'utf8')) : null
  const all = chains()
  const list = ok ? ok.map(i => all.find(c => c.id === i)).filter(Boolean) : all
  return list[(seed - 1) % list.length]
}

const sh = (cmd, args, opt = {}) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28, ...opt })

function repoPath(image) {
  const wd = sh('docker', ['inspect', '-f', '{{.Config.WorkingDir}}', image]).trim()
  return wd && wd !== '/' ? wd : '/testbed'
}

/** Runs a shell command in the chain image with `dir` mounted as the repo. Returns {out, code}. */
export function inImage(image, dir, command, { timeoutS = 900 } = {}) {
  const rp = repoPath(image)
  try {
    return { out: sh('docker', ['run', '--rm', ...RUN_FLAGS, '-v', `${dir}:${rp}`, '-w', rp, image, 'bash', '-lc', `${command}\n${CHOWN}`], { timeout: timeoutS * 1000 }), code: 0 }
  } catch (e) { return { out: String(e.stdout ?? '') + String(e.stderr ?? ''), code: e.status ?? 1 } }
}

export function prepare(dir, ctx) {
  const chain = pick(ctx.seed), rp = repoPath(chain.image)
  const cid = sh('docker', ['create', chain.image]).trim()
  try { sh('docker', ['cp', `${cid}:${rp}/.`, dir]) } finally { sh('docker', ['rm', '-f', cid]) }
  sh('docker', ['run', '--rm', '-u', '0', '-v', `${dir}:/mnt/repo`, chain.image, 'chown', '-R', UID, '/mnt/repo'])
  sh('git', ['config', '--global', '--add', 'safe.directory', dir], { stdio: 'ignore' })
  try { sh('git', ['checkout', '-q', '-f', chain.base_commit], { cwd: dir }) } catch {}
  // `./t` = run a command inside the project's test environment (tests need the image's Python env)
  writeFileSync(join(dir, 't'), `#!/bin/sh\n# Run a command inside the project's test environment, e.g. ./t pytest tests/test_x.py -x\nexec docker run --rm -e PYTHONDONTWRITEBYTECODE=1 -v "$PWD":${rp} -w ${rp} ${chain.image} bash -lc "$* ; __rc=\\$?; chown -R ${UID} . 2>/dev/null; exit \\$__rc"\n`)
  chmodSync(join(dir, 't'), 0o755)
  appendFileSync(join(dir, '.git/info/exclude'), '\nt\n')
  const n = chain.bugs.length
  const first = `You are the maintainer of ${chain.repo} (checked out in this directory). You will receive ${n} bug reports, one after another, in this same conversation. Fix each one in the code, in order; each report is a separate issue but they touch the same code, so earlier fixes matter for later ones. Do not break earlier fixes or existing tests.

Python and the dependencies are NOT installed on this machine directly. Run anything that needs them through \`./t\`, which executes inside the project's test environment, e.g. \`./t pytest -x tests/some_test.py\`. Do not edit test files unless a bug report asks for it (the maintainers have their own tests for each report). When you have fixed a report, say "FIXED" and wait for the next one.

Bug report 1 of ${n}:

${chain.bugs[0].problem_statement}`
  const followups = chain.bugs.slice(1).map((b, i) => `Bug report ${i + 2} of ${n}:\n\n${b.problem_statement}`)
  return { prompt: first, followups, chain: { id: chain.id, repo: chain.repo, bugs: n } }
}

/** Parse `pytest -rA` output into {id: 'PASSED'|'FAILED'|'ERROR'}. */
export function parseResults(out) {
  const r = {}
  for (const l of out.split('\n')) { const m = l.match(/^(PASSED|FAILED|ERROR|XFAIL|XPASS|SKIPPED)\s+(\S+)/); if (m) r[m[2]] = m[1] }
  return r
}

/**
 * Grade bug k (0-based) on a COPY of the workdir: apply that bug's hidden test patch, run its test command, require
 * all FAIL_TO_PASS to pass and no PASS_TO_PASS to fail. Also re-checks every EARLIER bug's F2P (regressions).
 */
export function gradeBug(dir, ctx, k) {
  const chain = pick(ctx.seed), tmp = mkdtempSync(join(tmpdir(), 'cxb-grade-'))
  try {
    cpSync(dir, tmp, { recursive: true })
    const res = { bug: k + 1, f2pOk: false, p2pOk: false, regressions: 0, applied: true }
    const check = (b, label) => {
      try { writeFileSync(join(tmp, '.tp.patch'), b.test_patch); sh('git', ['apply', '--whitespace=nowarn', '.tp.patch'], { cwd: tmp, stdio: 'pipe' }) } catch { if (label === 'cur') res.applied = false }
      const { out } = inImage(chain.image, tmp, b.test_cmds.replace(/^cd \S+ && /, ''))
      const r = parseResults(out)
      const f2p = b.FAIL_TO_PASS.filter(t => r[t] === 'PASSED').length, p2pBad = b.PASS_TO_PASS.filter(t => r[t] === 'FAILED' || r[t] === 'ERROR').length
      return { f2pAll: b.FAIL_TO_PASS.length > 0 && f2p === b.FAIL_TO_PASS.length, p2pBad, f2p, n: b.FAIL_TO_PASS.length, ran: Object.keys(r).length }
    }
    const cur = check(chain.bugs[k], 'cur')
    Object.assign(res, { f2pOk: cur.f2pAll, p2pOk: cur.p2pBad === 0, f2pPassed: cur.f2p, f2pTotal: cur.n, testsRan: cur.ran, p2pBroken: cur.p2pBad })
    for (let j = 0; j < k; j++) { const o = check(chain.bugs[j], 'old'); if (!o.f2pAll) res.regressions++ }
    res.solved = res.f2pOk && res.p2pOk && res.regressions === 0
    return res
  } finally { rmSync(tmp, { recursive: true, force: true }) }
}

/** After the last turn: aggregate per-bug results (`turnResults`) into chain-level metrics. */
export function summarize(turnResults) {
  const n = turnResults.length, solved = turnResults.map(t => (t.solved ? 1 : 0))
  const out = { chainLength: n, bugsSolved: solved.reduce((a, b) => a + b, 0), chainSolvedShare: solved.reduce((a, b) => a + b, 0) / n, success: solved.every(Boolean) ? 1 : 0, regressionsTotal: turnResults.reduce((a, t) => a + t.regressions, 0) }
  turnResults.forEach((t, i) => { out[`bug${i + 1}Solved`] = solved[i] })
  out.lastBugSolved = solved[n - 1]
  out.lateBugsSolvedShare = solved.slice(Math.ceil(n / 2)).reduce((a, b) => a + b, 0) / Math.max(1, n - Math.ceil(n / 2))   // deep half of the chain
  out.earlyBugsSolvedShare = solved.slice(0, Math.ceil(n / 2)).reduce((a, b) => a + b, 0) / Math.ceil(n / 2)
  return out
}
