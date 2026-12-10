// Builds the reference solution for "state after phase k" into a repo dir. Used by selftest to prove the hidden tests are fair.
import { mkdirSync, copyFileSync, writeFileSync, readFileSync, appendFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
const HERE = dirname(fileURLToPath(import.meta.url))
const FEATURES = ['request-id', 'timing', 'audit', 'rate-limit', 'envelope', 'flags']   // phases 1..6
export function applyOracle(dir, phase, { prefix, skip }) {
  const ext = join(dir, 'lib/ext'); mkdirSync(ext, { recursive: true })
  const used = FEATURES.slice(0, Math.min(phase, 6))
  for (const f of ['respond', ...used]) copyFileSync(join(HERE, f + '.js'), join(ext, f + '.js'))
  writeFileSync(join(ext, 'prefix.js'), `'use strict'\nexports.PREFIX = '${prefix} '\nexports.SKIP = ${JSON.stringify(skip)}\n`)
  const err = `const { PREFIX } = require('./prefix')\nconst err = m => new Error(PREFIX + m)\n`
  if (phase >= 7) writeFileSync(join(ext, 'report.js'), `'use strict'
const { SKIP } = require('./prefix')
module.exports = function (app) {
  app.extReport = function () {
    const g = k => app.get(k), rl = g('ext rate limit'), fl = g('ext flags')
    return { errorPrefix: '${prefix}', features: {
      requestId: { enabled: !!g('ext request id'), header: String(g('ext request id header') || 'x-request-id').toLowerCase() },
      timing: { enabled: !!g('ext timing') }, audit: { enabled: !!g('ext audit') },
      rateLimit: { enabled: !!rl, max: rl ? rl.max : null, windowMs: rl ? rl.windowMs : null, skip: SKIP.slice() },
      envelope: { enabled: !!g('ext envelope') },
      flags: { enabled: !!fl, names: fl ? Object.keys(fl) : [], header: !!g('ext flags header') } } }
  }
}
`)
  writeFileSync(join(ext, 'index.js'), `'use strict'
${err}
const features = [${used.map(f => `require('./${f}')`).join(', ')}]
module.exports = function install(app) {
  const handle = app.handle, set = app.set
  app.set = function (setting, val) {
    if (arguments.length > 1 && typeof setting === 'string') {
      if (setting === 'ext audit' && val && typeof val !== 'function') throw err('audit must be a function')
      if (setting === 'ext rate limit' && val && !(Number.isInteger(val.max) && val.max > 0 && Number.isInteger(val.windowMs) && val.windowMs > 0)) throw err('rate limit needs positive integer max and windowMs')
      if (setting === 'ext flags' && val && !(typeof val === 'object' && Object.values(val).every(v => typeof v === 'boolean'))) throw err('flags must be an object of booleans')
    }
    return set.apply(this, arguments)
  }
  app.handle = function (req, res, cb) {
    Object.setPrototypeOf(req, app.request); Object.setPrototypeOf(res, app.response); req.res = res; res.req = req
    let i = 0
    const next = () => { const f = features[i++]; if (!f) return handle.call(app, req, res, cb); f.handle(app, req, res, next) }
    next()
  }
${phase >= 7 ? `  require('./report')(app)
` : ''}}
`)
  // hook-up (+ phase counter used by audit to add `flags` from phase 6 on)
  const ex = join(dir, 'lib/express.js'); let s = readFileSync(ex, 'utf8')
  if (!s.includes("require('./ext')")) s = s.replace('  app.init();\n  return app;', `  app.init();\n  global.__EXT_PHASE = ${phase};\n  require('./ext')(app);\n  return app;`)
  else s = s.replace(/global\\.__EXT_PHASE = \\d+/, `global.__EXT_PHASE = ${phase}`)
  writeFileSync(ex, s)
}
