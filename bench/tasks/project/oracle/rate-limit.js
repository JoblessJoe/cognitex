'use strict'
const { error } = require('./respond')
const { PREFIX, SKIP } = require('./prefix')
const buckets = new WeakMap()
exports.handle = function (app, req, res, next) {
  const cfg = app.get('ext rate limit')
  if (!cfg) return next()
  const path = (req.originalUrl || req.url).split('?')[0]
  if (SKIP.some(p => path.startsWith(p))) return next()
  let map = buckets.get(app)
  if (!map) buckets.set(app, map = new Map())
  const now = Date.now(), key = req.ip
  let b = map.get(key)
  if (!b || b.reset <= now) map.set(key, b = { count: 0, reset: now + cfg.windowMs })
  if (++b.count > cfg.max) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil((b.reset - now) / 1000))))
    return error(app, req, res, 429, PREFIX + 'rate limit exceeded')
  }
  next()
}
