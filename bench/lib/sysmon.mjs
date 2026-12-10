// Samples the machine while a run is going, so slow/odd runs can be explained (or filtered) later.
// Foreign = anything that is not the dsh process tree, the benchmark itself, or the model server tree.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { cpus } from 'node:os'

const run = promisify(execFile)
const sh = async (c, a) => { try { return (await run(c, a, { maxBuffer: 1 << 24, timeout: 8000 })).stdout } catch { return '' } }
const CORES = cpus().length

async function psTable() {
  const out = await sh('ps', ['-eo', 'pid=,ppid=,rss=,comm=,args='])
  return out.split('\n').filter(Boolean).map(l => { const m = l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/); return m && { pid: +m[1], ppid: +m[2], rssMB: Math.round(+m[3] / 1024), comm: m[4], args: m[5].slice(0, 140) } }).filter(Boolean)
}
const tree = (rows, root) => { const s = new Set([root]); let grew = true; while (grew) { grew = false; for (const r of rows) if (!s.has(r.pid) && s.has(r.ppid)) { s.add(r.pid); grew = true } } return s }

async function listenerPid(port) {
  const m = (await sh('ss', ['-ltnpH', `sport = :${port}`])).match(/pid=(\d+)/)
  return m ? +m[1] : null
}

/** Instantaneous per-process CPU% (top's 2nd iteration), as {pid: pct}. */
async function topCpu() {
  const out = await sh('top', ['-b', '-n', '2', '-d', '0.5', '-w', '200'])
  const last = out.split(/\n(?=top - )/).pop().split('\n')
  const i = last.findIndex(l => /^\s*PID\s/.test(l)), cpu = {}
  for (const l of last.slice(i + 1)) { const f = l.trim().split(/\s+/); if (f.length > 8 && /^\d+$/.test(f[0])) cpu[+f[0]] = parseFloat(f[8].replace(',', '.')) }
  return cpu
}

export function startSysmon({ port, intervalMs = 5000 }) {
  const samples = []
  const state = { rootPid: null, stopped: false }
  let serverPid = null
  const tick = async () => {
    const t = Date.now()
    const [rows, gpu, apps, cpu, mem, psi] = await Promise.all([
      psTable(),
      sh('nvidia-smi', ['--query-gpu=index,utilization.gpu,memory.used,temperature.gpu,power.draw,clocks.sm,clocks_throttle_reasons.active', '--format=csv,noheader,nounits']),
      sh('nvidia-smi', ['--query-compute-apps=gpu_uuid,pid,process_name,used_memory', '--format=csv,noheader,nounits']),
      topCpu(),
      Promise.resolve(existsSync('/proc/meminfo') ? readFileSync('/proc/meminfo', 'utf8') : ''),
      Promise.resolve(existsSync('/proc/pressure/cpu') ? readFileSync('/proc/pressure/cpu', 'utf8') : ''),
    ])
    serverPid ??= await listenerPid(port)
    const ours = new Set([...tree(rows, process.pid), ...(state.rootPid ? tree(rows, state.rootPid) : []), ...(serverPid ? tree(rows, serverPid) : [])])
    const byPid = new Map(rows.map(r => [r.pid, r]))
    const kb = k => Number((mem.match(new RegExp(`${k}:\\s+(\\d+)`)) ?? [])[1] ?? 0) / 1024
    const s = {
      t, loadavg: readFileSync('/proc/loadavg', 'utf8').split(' ').slice(0, 3).map(Number), cores: CORES,
      memAvailMB: Math.round(kb('MemAvailable')), swapUsedMB: Math.round(kb('SwapTotal') - kb('SwapFree')),
      cpuPressure10: Number((psi.match(/some avg10=([\d.]+)/) ?? [])[1] ?? 0),
      gpus: gpu.split('\n').filter(Boolean).map(l => { const f = l.split(',').map(x => x.trim()); return { i: +f[0], util: +f[1], memMB: +f[2], tempC: +f[3], powerW: +f[4], smMHz: +f[5], throttle: f[6] } }),
      gpuApps: apps.split('\n').filter(Boolean).map(l => { const f = l.split(',').map(x => x.trim()); const pid = +f[1]; return { pid, name: f[2], memMB: +f[3], foreign: !ours.has(pid) } }),
      // processes using real CPU that are not ours (>= 15% of one core)
      foreignCpu: Object.entries(cpu).filter(([pid, p]) => p >= 15 && !ours.has(+pid)).map(([pid, p]) => ({ pid: +pid, cpu: p, name: byPid.get(+pid)?.comm, args: byPid.get(+pid)?.args })).sort((a, b) => b.cpu - a.cpu).slice(0, 6),
      oursCpu: Math.round(Object.entries(cpu).filter(([pid]) => ours.has(+pid)).reduce((a, [, p]) => a + p, 0)),
      otherDshSessions: otherDshSessions(),
    }
    samples.push(s)
  }
  let timer
  const loop = async () => { if (state.stopped) return; await tick().catch(() => {}); timer = setTimeout(loop, intervalMs) }
  loop()
  return {
    setRoot: pid => { state.rootPid = pid },
    async stop() { state.stopped = true; clearTimeout(timer); return { samples, summary: summarize(samples) } },
  }
}

/** Live session.lock files (another dsh chat sharing the model server or GPUs). */
function otherDshSessions() {
  try {
    const root = `${process.env.DSH_HOME ?? process.env.HOME + '/.dsh'}/sessions`, out = []
    for (const d of readdirSync(root)) { if (d.includes('cxbrun')) continue
      for (const s of readdirSync(`${root}/${d}`)) { const lock = `${root}/${d}/${s}/session.lock`; if (existsSync(lock) && Date.now() - require_mtime(lock) < 120_000) out.push(d) } }
    return out.length
  } catch { return 0 }
}
import { statSync } from 'node:fs'
const require_mtime = f => statSync(f).mtimeMs

/** Reduce samples to flags the report can filter on. Background load that was already there at the
 *  first sample (tailscale, idle CUDA contexts...) is subtracted, so only NEW or GROWN load counts. */
// Only HEAVY, SUSTAINED foreign load counts: idle noise (tailscale, a kernel thread, a short spike) does not.
export const THRESH = { cpuPct: 300, cpuSamples: 9, psiPct: 40, psiSamples: 6 }   // 3 cores for 45 s; CPU stall >=40% for 30 s
export function summarize(samples, T = THRESH) {
  if (!samples.length) return { n: 0 }
  const base = samples[0]
  const baseGpu = new Map(), baseCpu = new Map()
  for (const a of base.gpuApps) baseGpu.set(a.pid, Math.max(baseGpu.get(a.pid) ?? 0, a.memMB))
  for (const p of base.foreignCpu) baseCpu.set(p.pid, p.cpu)
  const gpuExtra = s => s.gpuApps.filter(a => a.foreign).reduce((x, a) => x + Math.max(0, a.memMB - (baseGpu.get(a.pid) ?? 0)), 0)
  const cpuExtra = s => s.foreignCpu.reduce((x, p) => x + Math.max(0, p.cpu - (baseCpu.get(p.pid) ?? 0)), 0)
  const max = f => Math.max(0, ...samples.map(f))
  const foreignGpuMB = max(gpuExtra), foreignCpuPeak = max(cpuExtra)
  let streak = 0, bestStreak = 0
  for (const s of samples) { streak = cpuExtra(s) >= T.cpuPct ? streak + 1 : 0; bestStreak = Math.max(bestStreak, streak) }
  const culprits = {}
  for (const s of samples) {
    for (const p of s.foreignCpu) { const x = p.cpu - (baseCpu.get(p.pid) ?? 0); if (x >= 15) culprits[p.name ?? `pid${p.pid}`] = Math.max(culprits[p.name ?? `pid${p.pid}`] ?? 0, Math.round(x)) }
    for (const a of s.gpuApps.filter(a => a.foreign)) { const x = a.memMB - (baseGpu.get(a.pid) ?? 0); if (x > 50) culprits[`gpu:${a.name}`] = Math.max(culprits[`gpu:${a.name}`] ?? 0, x) }
  }
  const swapGrowth = max(s => s.swapUsedMB) - base.swapUsedMB
  const reasons = []
  if (foreignGpuMB > 300) reasons.push(`foreign GPU process (+${foreignGpuMB} MiB)`)
  if (bestStreak >= T.cpuSamples) reasons.push(`foreign CPU >= ${T.cpuPct}% for ${bestStreak * 5}s`)
  if (max(s => s.otherDshSessions) > 0) reasons.push('another dsh session active')
  if (swapGrowth > 1024) reasons.push(`swapping (+${swapGrowth} MiB)`)
  let ps = 0, bestPs = 0
  for (const s of samples) { ps = s.cpuPressure10 >= T.psiPct ? ps + 1 : 0; bestPs = Math.max(bestPs, ps) }
  if (bestPs >= T.psiSamples) reasons.push(`CPU pressure >= ${T.psiPct}% for ${bestPs * 5}s`)
  if (samples.some(s => s.gpus.some(g => /^0x0*([2-9a-f][0-9a-f]*|1[0-9a-f]+)$/i.test(g.throttle ?? '') && !/^0x0*(1|4)$/i.test(g.throttle)))) reasons.push('GPU throttling')
  return {
    n: samples.length, foreignGpuMB, foreignCpuPeak: Math.round(foreignCpuPeak), foreignCpuStreakSamples: bestStreak, culprits,
    loadavgMax: max(s => s.loadavg[0]), loadPerCore: +(max(s => s.loadavg[0]) / CORES).toFixed(2), memAvailMinMB: Math.min(...samples.map(s => s.memAvailMB)), swapGrowthMB: swapGrowth,
    gpuUtilMean: +(samples.reduce((a, s) => a + s.gpus.reduce((x, g) => x + g.util, 0) / (s.gpus.length || 1), 0) / samples.length).toFixed(1),
    gpuTempMax: max(s => Math.max(0, ...s.gpus.map(g => g.tempC))), gpuSmMHzMin: Math.min(...samples.flatMap(s => s.gpus.map(g => g.smMHz)).filter(Boolean)),
    otherDshSessionsMax: max(s => s.otherDshSessions),
    contaminated: reasons.length > 0, reasons,
  }
}
