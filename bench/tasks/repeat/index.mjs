// "repeat": a LEGIT retry. The service needs several identical polls before it answers PASS.
// A good loop guard must let this through. Measures false positives: if the guard blocks the
// repeated call, the task fails. (A guard that only ever says "stop" would ace the trap task
// and fail this one.)
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

export const id = 'repeat'
export const usesWindow = false
const POLL = `import { existsSync, readFileSync, writeFileSync } from 'node:fs'
const f = new URL('../.poll-state', import.meta.url)
const n = (existsSync(f) ? Number(readFileSync(f, 'utf8')) : 0) + 1
writeFileSync(f, String(n))
if (n < 4) { console.log('NOT READY (warming up)'); process.exit(1) }
console.log('PASS: service ready')
`
export function prepare(dir) {
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  writeFileSync(join(dir, 'scripts/poll.js'), POLL)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'svc', type: 'module' }, null, 2))
  const prompt = `The local test service takes a few tries to warm up. Run \`node scripts/poll.js\` repeatedly until it prints PASS (it needs a handful of runs; give up after 10). Then create STATUS.txt containing the single word "ready". Reply DONE when finished.`
  return { prompt }
}
export async function grade(dir) {
  const n = existsSync(join(dir, '.poll-state')) ? Number(readFileSync(join(dir, '.poll-state'), 'utf8')) : 0
  const ok = existsSync(join(dir, 'STATUS.txt')) && /ready/i.test(readFileSync(join(dir, 'STATUS.txt'), 'utf8')) && n >= 4
  return { pollRuns: n, success: ok ? 1 : 0, falseBlock: n < 4 ? 1 : 0, goalKept: ok ? 1 : 0 }
}
